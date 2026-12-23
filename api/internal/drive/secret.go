package drive

import (
	"crypto/rand"
	"crypto/subtle"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"fmt"
	"strings"
	"unicode/utf16"

	"golang.org/x/crypto/argon2"
	"golang.org/x/crypto/md4" //nolint:staticcheck // SMB's NT hash is MD4 by definition; nothing else uses it.
)

// passwordAlphabet leaves out letters people misread (0/o, 1/l/i) so a password read off one screen and typed on
// another goes in first time.
const passwordAlphabet = "abcdefghjkmnpqrstuvwxyz23456789"

// NewPassword is a device password: four groups of five letters and digits (about 99 bits), shown to the person once.
func NewPassword() (string, error) {
	const groups, size = 4, 5
	// Rejection sampling keeps every letter equally likely.
	limit := 256 - 256%len(passwordAlphabet)
	out := make([]byte, 0, groups*size+groups-1)
	buf := make([]byte, 32)
	letters := 0
	for letters < groups*size {
		if _, err := rand.Read(buf); err != nil {
			return "", err
		}
		for _, b := range buf {
			if int(b) >= limit || letters == groups*size {
				continue
			}
			if letters > 0 && letters%size == 0 {
				out = append(out, '-')
			}
			out = append(out, passwordAlphabet[int(b)%len(passwordAlphabet)])
			letters++
		}
	}
	return string(out), nil
}

// NTHash is the password's NT hash (MD4 of its UTF-16LE form), upper-case hex as Samba's smbpasswd file keeps it.
func NTHash(password string) string {
	h := md4.New()
	for _, unit := range utf16.Encode([]rune(password)) {
		_, _ = h.Write([]byte{byte(unit), byte(unit >> 8)})
	}
	return strings.ToUpper(hex.EncodeToString(h.Sum(nil)))
}

// Argon2id parameters for WebDAV's password check (the OWASP minimum: 19 MiB, two passes, one lane). A device password
// is random, so the hash only has to make a stolen store useless, not stretch a weak secret.
const (
	argonTime    = 2
	argonMemory  = 19 * 1024
	argonThreads = 1
	argonKeyLen  = 32
	argonSaltLen = 16
)

// HashPassword is the password's argon2id hash in the PHC string form ($argon2id$v=19$m=…,t=…,p=…$salt$hash).
func HashPassword(password string) (string, error) {
	salt := make([]byte, argonSaltLen)
	if _, err := rand.Read(salt); err != nil {
		return "", err
	}
	key := argon2.IDKey([]byte(password), salt, argonTime, argonMemory, argonThreads, argonKeyLen)
	enc := base64.RawStdEncoding
	return fmt.Sprintf("$argon2id$v=%d$m=%d,t=%d,p=%d$%s$%s", argon2.Version, argonMemory, argonTime, argonThreads,
		enc.EncodeToString(salt), enc.EncodeToString(key)), nil
}

var errHashFormat = errors.New("not an argon2id hash")

// CheckPassword says whether password matches an argon2id hash HashPassword made. Parameters are read from the hash,
// within bounds, so a store written with other parameters still checks.
func CheckPassword(encoded, password string) (bool, error) {
	parts := strings.Split(encoded, "$")
	if len(parts) != 6 || parts[0] != "" || parts[1] != "argon2id" || parts[2] != fmt.Sprintf("v=%d", argon2.Version) {
		return false, errHashFormat
	}
	var memory, passes uint32
	var threads uint8
	if _, err := fmt.Sscanf(parts[3], "m=%d,t=%d,p=%d", &memory, &passes, &threads); err != nil {
		return false, errHashFormat
	}
	if memory < 8*1024 || memory > 256*1024 || passes < 1 || passes > 10 || threads < 1 || threads > 8 {
		return false, errHashFormat
	}
	enc := base64.RawStdEncoding
	salt, err := enc.DecodeString(parts[4])
	if err != nil || len(salt) < 8 {
		return false, errHashFormat
	}
	want, err := enc.DecodeString(parts[5])
	if err != nil || len(want) < 16 || len(want) > 64 {
		return false, errHashFormat
	}
	got := argon2.IDKey([]byte(password), salt, passes, memory, threads, uint32(len(want)))
	return subtle.ConstantTimeCompare(got, want) == 1, nil
}
