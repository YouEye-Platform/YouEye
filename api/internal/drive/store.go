package drive

import (
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
)

// StoreSchema is devices.json's schema.
const StoreSchema = "youeye.drive.devices.v1"

// MaxDevicesPerPerson bounds one person's device passwords.
const MaxDevicesPerPerson = 50

// Device is one device password: the login a computer signs in with, and the two hashes of its password (Samba's NT
// hash for SMB, argon2id for WebDAV). The password itself is never kept.
type Device struct {
	ID       string `json:"id"`
	PersonID string `json:"personId"`
	// Name is what the person called it ("Anna's MacBook").
	Name string `json:"name"`
	// Login is the user name the device signs in with: the person's username, "~" and a number no other device had
	// (anna~3). SMB checks one password per user name, so each device has its own; "~" is never in a username, so a
	// login can't be someone's username. It stays the same when the person's username changes.
	Login      string     `json:"login"`
	NTHash     string     `json:"ntHash"`
	Hash       string     `json:"hash"`
	CreatedAt  time.Time  `json:"createdAt"`
	LastUsedAt *time.Time `json:"lastUsedAt,omitempty"`
}

// PublicDevice is a device as the Control Panel shows it (no hashes).
type PublicDevice struct {
	ID         string     `json:"id"`
	Name       string     `json:"name"`
	Login      string     `json:"login"`
	CreatedAt  time.Time  `json:"createdAt"`
	LastUsedAt *time.Time `json:"lastUsedAt,omitempty"`
}

func (d Device) Public() PublicDevice {
	return PublicDevice{ID: d.ID, Name: d.Name, Login: d.Login, CreatedAt: d.CreatedAt, LastUsedAt: d.LastUsedAt}
}

type storeFile struct {
	Schema  string   `json:"schema"`
	Next    int      `json:"next"`
	Devices []Device `json:"devices"`
}

// Store keeps the device passwords in one JSON file, written whole (temporary file, fsync, rename, folder fsync).
type Store struct {
	path string
	mu   sync.Mutex
	data storeFile
	// lastUsedSaved is when last-used times were last written: they change on every sign-in, so they are written at
	// most once a minute (Touch).
	lastUsedSaved time.Time
	dirty         bool
	// unsaved are devices revoked whose removal could not be written yet (the config disk full): they are out of
	// data already, so nothing signs in with them, and every later write (Flush, Add, Revoke, Forget) saves it.
	unsaved []Device
}

// ErrNotSaved is returned by Revoke when the devices are revoked but the file could not be written yet.
var ErrNotSaved = errors.New("the device password is removed, but the change is not saved yet")

// OpenStore reads the store at path (a missing file is an empty store).
func OpenStore(path string) (*Store, error) {
	s := &Store{path: path, data: storeFile{Schema: StoreSchema, Next: 1}}
	raw, err := os.ReadFile(path)
	if errors.Is(err, os.ErrNotExist) {
		return s, nil
	}
	if err != nil {
		return nil, err
	}
	if err := json.Unmarshal(raw, &s.data); err != nil || s.data.Schema != StoreSchema {
		return nil, fmt.Errorf("the device password store %s is unreadable", path)
	}
	if s.data.Next < 1 {
		s.data.Next = 1
	}
	for _, d := range s.data.Devices {
		if n := loginNumber(d.Login); n >= s.data.Next {
			s.data.Next = n + 1
		}
	}
	return s, nil
}

func loginNumber(login string) int {
	i := strings.LastIndexByte(login, '~')
	if i < 0 {
		return 0
	}
	n, _ := strconv.Atoi(login[i+1:])
	return n
}

// ErrTooManyDevices is returned when a person already has MaxDevicesPerPerson device passwords.
var ErrTooManyDevices = errors.New("too many device passwords")

// ErrDeviceName is returned for a device without a name, or with one too long or not printable.
var ErrDeviceName = errors.New("give the device a name of up to 64 characters")

// ErrNoDevice is returned for a device that is not the person's.
var ErrNoDevice = errors.New("no such device password")

// Add makes a device password for person and returns the device and its password (the only time it is shown).
func (s *Store) Add(person Person, name string) (Device, string, error) {
	name = strings.TrimSpace(name)
	if name == "" || !printable(name, 64) {
		return Device{}, "", ErrDeviceName
	}
	password, err := NewPassword()
	if err != nil {
		return Device{}, "", err
	}
	hash, err := HashPassword(password)
	if err != nil {
		return Device{}, "", err
	}
	id := make([]byte, 8)
	if _, err := rand.Read(id); err != nil {
		return Device{}, "", err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	count := 0
	for _, d := range s.data.Devices {
		if d.PersonID == person.ID {
			count++
		}
	}
	if count >= MaxDevicesPerPerson {
		return Device{}, "", ErrTooManyDevices
	}
	device := Device{ID: hex.EncodeToString(id), PersonID: person.ID, Name: name,
		Login: person.Username + "~" + strconv.Itoa(s.data.Next), NTHash: NTHash(password), Hash: hash,
		CreatedAt: time.Now().UTC().Truncate(time.Second)}
	next := s.data
	next.Next++
	next.Devices = append(append([]Device{}, s.data.Devices...), device)
	if err := s.write(next); err != nil {
		return Device{}, "", err
	}
	s.data = next
	s.unsaved = nil
	return device, password, nil
}

// List is a person's devices, oldest first.
func (s *Store) List(personID string) []Device {
	s.mu.Lock()
	defer s.mu.Unlock()
	var out []Device
	for _, d := range s.data.Devices {
		if d.PersonID == personID {
			out = append(out, d)
		}
	}
	sort.SliceStable(out, func(i, j int) bool { return out[i].CreatedAt.Before(out[j].CreatedAt) })
	return out
}

// All is every device.
func (s *Store) All() []Device {
	s.mu.Lock()
	defer s.mu.Unlock()
	return append([]Device{}, s.data.Devices...)
}

// ByLogin finds a device by its login.
func (s *Store) ByLogin(login string) (Device, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, d := range s.data.Devices {
		if d.Login == login {
			return d, true
		}
	}
	return Device{}, false
}

// Revoke removes one of a person's devices (deviceID) or, with deviceID "", all of them. It returns the removed ones.
// When the file can't be written they are removed all the same (List, All and ByLogin no longer have them) and
// ErrNotSaved is returned; the next write saves it, and a Revoke of a device still waiting tries again.
func (s *Store) Revoke(personID, deviceID string) ([]Device, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	match := func(d Device) bool { return d.PersonID == personID && (deviceID == "" || d.ID == deviceID) }
	next := s.data
	next.Devices = nil
	var removed []Device
	for _, d := range s.data.Devices {
		if match(d) {
			removed = append(removed, d)
			continue
		}
		next.Devices = append(next.Devices, d)
	}
	for _, d := range s.unsaved {
		if match(d) {
			removed = append(removed, d)
		}
	}
	if deviceID != "" && len(removed) == 0 {
		return nil, ErrNoDevice
	}
	if len(removed) == 0 {
		return nil, nil
	}
	if err := s.write(next); err != nil {
		s.data = next
		for _, d := range removed {
			if !containsDevice(s.unsaved, d.ID) {
				s.unsaved = append(s.unsaved, d)
			}
		}
		return removed, fmt.Errorf("%w: %v", ErrNotSaved, err)
	}
	s.data = next
	s.unsaved = nil
	return removed, nil
}

func containsDevice(devices []Device, id string) bool {
	for _, d := range devices {
		if d.ID == id {
			return true
		}
	}
	return false
}

// Forget deletes the device passwords of everyone not in keep (people who are gone for good) and returns them.
// When the file can't be written they are removed all the same (as by Revoke) and ErrNotSaved is returned with them;
// a removal still waiting from earlier is saved when the file can be written, and never makes Forget fail.
func (s *Store) Forget(keep map[string]bool) ([]Device, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	next := s.data
	next.Devices = nil
	var removed []Device
	for _, d := range s.data.Devices {
		if keep[d.PersonID] {
			next.Devices = append(next.Devices, d)
		} else {
			removed = append(removed, d)
		}
	}
	if len(removed) == 0 {
		if len(s.unsaved) > 0 {
			s.flushLocked()
		}
		return nil, nil
	}
	if err := s.write(next); err != nil {
		s.data = next
		for _, d := range removed {
			if !containsDevice(s.unsaved, d.ID) {
				s.unsaved = append(s.unsaved, d)
			}
		}
		return removed, fmt.Errorf("%w: %v", ErrNotSaved, err)
	}
	s.data = next
	s.unsaved = nil
	return removed, nil
}

// Touch records that a device signed in now. It is written at most once a minute (Flush writes what is left).
func (s *Store) Touch(login string, at time.Time) {
	s.mu.Lock()
	defer s.mu.Unlock()
	at = at.UTC().Truncate(time.Second)
	for i := range s.data.Devices {
		d := &s.data.Devices[i]
		if d.Login != login {
			continue
		}
		if d.LastUsedAt != nil && at.Sub(*d.LastUsedAt) < time.Minute {
			return
		}
		d.LastUsedAt = &at
		s.dirty = true
	}
	if s.dirty && time.Since(s.lastUsedSaved) >= time.Minute {
		s.flushLocked()
	}
}

// Flush writes last-used times and revokes not written yet.
func (s *Store) Flush() {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.dirty || len(s.unsaved) > 0 {
		s.flushLocked()
	}
}

func (s *Store) flushLocked() {
	if err := s.write(s.data); err == nil {
		s.dirty = false
		s.unsaved = nil
		s.lastUsedSaved = time.Now()
	}
}

func (s *Store) write(data storeFile) error {
	raw, err := json.MarshalIndent(data, "", " ")
	if err != nil {
		return err
	}
	return writeFileSync(s.path, append(raw, '\n'), 0o600)
}

// writeFileSync writes a file whole: a temporary file beside it, fsync, rename, folder fsync.
func writeFileSync(path string, data []byte, mode os.FileMode) error {
	dir := filepath.Dir(path)
	tmp, err := os.CreateTemp(dir, "."+filepath.Base(path)+".*")
	if err != nil {
		return err
	}
	name := tmp.Name()
	ok := false
	defer func() {
		if !ok {
			_ = os.Remove(name)
		}
	}()
	if err := tmp.Chmod(mode); err != nil {
		tmp.Close()
		return err
	}
	if _, err := tmp.Write(data); err != nil {
		tmp.Close()
		return err
	}
	if err := tmp.Sync(); err != nil {
		tmp.Close()
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	if err := os.Rename(name, path); err != nil {
		return err
	}
	ok = true
	if d, err := os.Open(dir); err == nil {
		_ = d.Sync()
		d.Close()
	}
	return nil
}
