package drive

import (
	"encoding/json"
	"errors"
	"net/http"
	"time"
)

func writeJSON(w http.ResponseWriter, status int, value any) {
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(value)
}

// refuse answers a person's request with why it was refused: a code the Control Panel says in their language, and the
// English reason for logs and older readers.
func refuse(w http.ResponseWriter, status int, code, reason string) {
	writeJSON(w, status, map[string]string{"code": code, "error": reason})
}

// Status is what /internal/v1/status answers.
type Status struct {
	Schema      string `json:"schema"`
	TimeMachine bool   `json:"time_machine,omitempty"`
	// BackupPeople have a Time Machine disk Drive serves now.
	BackupPeople []string  `json:"time_machine_people,omitempty"`
	Smbd         bool      `json:"smbd"`
	People       int       `json:"people"`
	Shared       int       `json:"shared"`
	Devices      int       `json:"devices"`
	Now          time.Time `json:"now"`
}

func (d *Drive) handleStatus(w http.ResponseWriter, _ *http.Request) {
	c := d.currentConfig()
	status := Status{Schema: "youeye.drive.status.v1", Smbd: d.smbd != nil && d.smbd.Running(), Devices: len(d.store.All()), Now: time.Now().UTC()}
	if c != nil {
		status.People, status.Shared = len(c.People), len(c.Shared)
		for _, p := range c.People {
			if p.TimeMachineLimit > 0 {
				status.TimeMachine = true
				status.BackupPeople = append(status.BackupPeople, p.ID)
			}
		}
	}
	writeJSON(w, http.StatusOK, status)
}

func (d *Drive) handleReload(w http.ResponseWriter, r *http.Request) {
	if err := d.Reload(); err != nil {
		writeJSON(w, http.StatusUnprocessableEntity, map[string]string{"error": err.Error()})
		return
	}
	d.handleStatus(w, r)
}

func (d *Drive) handleListDevices(w http.ResponseWriter, r *http.Request) {
	devices := d.store.List(r.PathValue("person"))
	out := make([]PublicDevice, 0, len(devices))
	for _, dev := range devices {
		out = append(out, dev.Public())
	}
	writeJSON(w, http.StatusOK, map[string]any{"devices": out, "share": d.shareName()})
}

// handleAddDevice makes a device password for a person in the config, and answers with it (shown once).
func (d *Drive) handleAddDevice(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Name string `json:"name"`
	}
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 4096)).Decode(&body); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "the request is not JSON with a name"})
		return
	}
	c := d.currentConfig()
	person, ok := c.Person(r.PathValue("person"))
	if !ok {
		refuse(w, http.StatusNotFound, "setting_up", "this person has no Drive yet")
		return
	}
	device, password, err := d.store.Add(person, body.Name)
	if errors.Is(err, ErrTooManyDevices) {
		refuse(w, http.StatusConflict, "password_limit", "remove a device password before you make another")
		return
	}
	if errors.Is(err, ErrDeviceName) {
		refuse(w, http.StatusBadRequest, "bad_name", err.Error())
		return
	}
	if err != nil {
		d.log.Error("device password not made", "error", err)
		writeJSON(w, http.StatusInternalServerError, map[string]string{"error": err.Error()})
		return
	}
	if err := d.applyDevices(); err != nil {
		// The device is kept: the next reload writes it to Samba.
		d.log.Error("device password not yet in Samba", "error", err)
	}
	writeJSON(w, http.StatusCreated, map[string]any{"device": device.Public(), "password": password})
}

// handleRevokeDevice removes one device password, or every one of the person's (their removal finished). Its SMB
// connections end and WebDAV refuses it at once. Samba is written first, without the device: when that fails nothing
// changed and the revoke can be tried again. When Drive's own store then can't be saved, the device is still out of
// memory (WebDAV and the next Samba write leave it out), its connections end, the answer is 500, and the save is
// retried by every later write and by a revoke of the same device.
func (d *Drive) handleRevokeDevice(w http.ResponseWriter, r *http.Request) {
	personID, deviceID := r.PathValue("person"), r.PathValue("device")
	d.applyMu.Lock()
	var gone []Device
	var keep []Device
	for _, dev := range d.store.All() {
		if dev.PersonID == personID && (deviceID == "" || dev.ID == deviceID) {
			gone = append(gone, dev)
		} else {
			keep = append(keep, dev)
		}
	}
	if len(gone) > 0 {
		if err := d.writeSamba(d.currentConfig(), keep); err != nil {
			d.applyMu.Unlock()
			writeJSON(w, http.StatusInternalServerError, map[string]string{"error": err.Error()})
			return
		}
		d.showViews(d.currentConfig(), keep)
	}
	removed, err := d.store.Revoke(personID, deviceID)
	d.applyMu.Unlock()
	d.auth.clear()
	if errors.Is(err, ErrNoDevice) {
		refuse(w, http.StatusNotFound, "no_such_password", "no such device password")
		return
	}
	if person, ok := d.currentConfig().Person(personID); ok && len(removed) > 0 && d.proc != nil {
		e := sessionEnds{Devices: map[int]map[string]bool{person.UID: {}}}
		for _, dev := range removed {
			e.Devices[person.UID][dev.Login] = true
		}
		_ = d.endSessions(r.Context(), e) // (what fails is tried again)
	}
	if err != nil {
		d.log.Error("device password revoke not saved", "error", err)
		refuse(w, http.StatusInternalServerError, "not_saved", err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]int{"removed": len(removed)})
}

// applyDevices writes Samba's files after a device change.
func (d *Drive) applyDevices() error {
	d.applyMu.Lock()
	defer d.applyMu.Unlock()
	c, devices := d.currentConfig(), d.store.All()
	d.showViews(c, devices)
	return d.writeSamba(c, devices)
}
