package mdns

import (
	"bytes"
	"encoding/json"
	"encoding/xml"
	"fmt"
	"golang.org/x/text/unicode/norm"
	"gopkg.in/yaml.v3"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"unicode"
)

const StatePath = "/var/lib/youeye-state/lan-announce.json"

type Drive struct {
	SMB         bool   `json:"smb"`
	TimeMachine string `json:"time_machine,omitempty"`
}

func replace(path string, data []byte, mode os.FileMode) (bool, error) {
	if old, err := os.ReadFile(path); err == nil && bytes.Equal(old, data) {
		return false, nil
	}
	f, err := os.CreateTemp(filepath.Dir(path), ".announce-")
	if err != nil {
		return false, err
	}
	defer os.Remove(f.Name())
	if _, err = f.Write(data); err == nil {
		err = f.Chmod(mode)
	}
	if closeErr := f.Close(); err == nil {
		err = closeErr
	}
	if err == nil {
		err = os.Rename(f.Name(), path)
	}
	return err == nil, err
}

func (d Drive) Save(path string) error {
	data, err := json.Marshal(d)
	if err != nil {
		return err
	}
	_, err = replace(path, data, 0600)
	return err
}

// Letters Unicode doesn't take apart into a plain letter and an accent.
var plainLetters = strings.NewReplacer("ß", "ss", "ø", "o", "ł", "l", "æ", "ae", "œ", "oe", "đ", "d", "ð", "d", "þ", "th", "ı", "i")

// Not a computer name: without a letter (or as a hexadecimal number) Windows reads it as an address, `7` as 0.0.0.7, and
// `localhost` is every computer itself.
var notAHost = regexp.MustCompile(`^([0-9-]*|0x[0-9a-f]*|localhost)$`)

// Label is the DNS label shared by the address record and the Windows computer name; empty when the name has none.
func Label(name string) string {
	var b strings.Builder
	for _, r := range plainLetters.Replace(norm.NFD.String(strings.ToLower(name))) {
		if unicode.Is(unicode.Mn, r) {
			continue
		}
		if r >= 'a' && r <= 'z' || r >= '0' && r <= '9' {
			b.WriteRune(r)
		} else if b.Len() > 0 && !strings.HasSuffix(b.String(), "-") {
			b.WriteByte('-')
		}
		if b.Len() == 63 {
			break
		}
	}
	label := strings.TrimRight(b.String(), "-")
	if notAHost.MatchString(label) {
		return ""
	}
	return label
}

type Announcement struct {
	Drive
	Name, Host, IP string
}

// Read the two atomic files together on every pass, including after a rename or setup restore.
func Current(ip, own string) Announcement {
	return read(StatePath, "/var/lib/youeye/config/youeye.yaml", ip, own)
}
func read(state, config, ip, own string) Announcement {
	var a Announcement
	data, err := os.ReadFile(state)
	if err != nil || json.Unmarshal(data, &a.Drive) != nil || !a.SMB || ip == "" {
		return Announcement{}
	}
	var site struct {
		Name  string `yaml:"site_name"`
		Ready bool   `yaml:"setup_completed"`
	}
	data, err = os.ReadFile(config)
	if err != nil || yaml.Unmarshal(data, &site) != nil || !site.Ready {
		return Announcement{}
	}
	a.Name = strings.TrimSpace(site.Name)
	if a.Name == "" {
		a.Name = HostName
	}
	a.Host = Label(a.Name)
	if a.Host == "" || a.Host == HostName {
		a.Host = own
	}
	a.IP = ip
	return a
}

func (a Announcement) service() []byte {
	var name bytes.Buffer
	// A DNS-SD instance is one DNS label, at most 63 bytes.
	n := a.Name
	for i, r := range n {
		if i+len(string(r)) > 63 {
			n = n[:i]
			break
		}
	}
	xml.EscapeText(&name, []byte(n))
	var b strings.Builder
	fmt.Fprintf(&b, `<?xml version="1.0" standalone="no"?>
<!DOCTYPE service-group SYSTEM "avahi-service.dtd">
<service-group>
<name replace-wildcards="no">%s</name>
<service><type>_smb._tcp</type><port>445</port></service>
<service><type>_device-info._tcp</type><port>0</port><txt-record>model=RackMac</txt-record></service>
`, name.String())
	if a.TimeMachine == "Time Machine" {
		b.WriteString(`<service><type>_adisk._tcp</type><port>9</port><txt-record>sys=waMa=0,adVF=0x100</txt-record><txt-record>dk0=adVN=Time Machine,adVF=0x82</txt-record></service>
`)
	}
	b.WriteString("</service-group>\n")
	return []byte(b.String())
}

// Publish writes or removes the service file Avahi reads; true when that changed. The box's own address records are not
// in it: Avahi's hosts file refuses a second name for the box's address, so `youeye mdns run` keeps that one itself.
func (a Announcement) Publish(dir string) (bool, error) {
	services := filepath.Join(dir, "avahi-services")
	if err := os.MkdirAll(services, 0755); err != nil {
		return false, err
	}
	file := filepath.Join(services, "drive.service")
	if !a.SMB {
		err := os.Remove(file)
		if os.IsNotExist(err) {
			return false, nil
		}
		return err == nil, err
	}
	return replace(file, a.service(), 0644)
}
