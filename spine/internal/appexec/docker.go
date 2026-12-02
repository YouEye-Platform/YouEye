package appexec

import (
	"bufio"
	"context"
	"crypto/rand"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"os/exec"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/youeye-platform/YouEye/spine/internal/logging"
)

// The Docker API version the stand-in speaks (what Nod's runtime proxy and Docker CLI 29 negotiate).
const apiVersion = "1.44"

const (
	maxBody          = 64 << 10
	maxEnv           = 64
	maxExecRecords   = 4096
	maxRunning       = 64
	execRecordTTL    = time.Hour
	peerCacheTTL     = 10 * time.Second
	peerRefreshEvery = 2 * time.Second
	instanceCacheTTL = 5 * time.Second
	// stopGrace is how long a stopped command gets between SIGTERM (which `incus exec` forwards) and SIGKILL.
	stopGrace = 5 * time.Second
)

var (
	versionPrefix  = regexp.MustCompile(`^/v1\.\d{1,3}(/.*)$`)
	inspectPath    = regexp.MustCompile(`^/containers/([^/]+)/json$`)
	execCreatePath = regexp.MustCompile(`^/containers/([^/]+)/exec$`)
	execPath       = regexp.MustCompile(`^/exec/([0-9a-f]{64})/(start|json)$`)
	envName        = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_]{0,127}$`)
)

// execRecord is one `docker exec`: created, then started once, then finished with its exit code.
type execRecord struct {
	id       string
	sidecar  string
	instance string
	spec     execCreate
	created  time.Time

	started  bool
	running  bool
	finished time.Time
	exitCode *int
	pid      int
	cancel   context.CancelFunc
	conn     net.Conn
}

type execCreate struct {
	User         string   `json:"User"`
	WorkingDir   string   `json:"WorkingDir"`
	Cmd          []string `json:"Cmd"`
	Env          []string `json:"Env"`
	AttachStdin  bool     `json:"AttachStdin"`
	AttachStdout bool     `json:"AttachStdout"`
	AttachStderr bool     `json:"AttachStderr"`
	Tty          bool     `json:"Tty"`
	Privileged   bool     `json:"Privileged"`
	Detach       bool     `json:"Detach"`
	DetachKeys   string   `json:"DetachKeys"`
}

var execCreateKeys = map[string]bool{
	"User": true, "WorkingDir": true, "Cmd": true, "Env": true, "AttachStdin": true, "AttachStdout": true,
	"AttachStderr": true, "Tty": true, "Privileged": true, "Detach": true, "DetachKeys": true, "ConsoleSize": true,
}

var execStartKeys = map[string]bool{"Detach": true, "Tty": true, "ConsoleSize": true}

type cachedInstance struct {
	instance Instance
	at       time.Time
}

// appServer is one app's stand-in: its listener on the app's gateway and its exec records.
type appServer struct {
	runtime Runtime
	gateway string
	server  *http.Server

	mu        sync.Mutex
	reg       Registration
	listenErr error
	serving   bool
	closed    bool
	execs     map[string]*execRecord
	running   int
	mainIPs   []string
	mainAt    time.Time
	instances map[string]cachedInstance
}

func newAppServer(runtime Runtime, reg Registration, gateway string) *appServer {
	app := &appServer{
		runtime:   runtime,
		gateway:   gateway,
		reg:       reg,
		execs:     map[string]*execRecord{},
		instances: map[string]cachedInstance{},
	}
	app.server = &http.Server{
		Handler:           app,
		ReadHeaderTimeout: 10 * time.Second,
		ReadTimeout:       30 * time.Second,
		IdleTimeout:       2 * time.Minute,
		MaxHeaderBytes:    16 << 10,
		ErrorLog:          nil,
	}
	return app
}

func (a *appServer) address() string { return net.JoinHostPort(a.gateway, strconv.Itoa(Port)) }

func (a *appServer) start(listen func(string) (net.Listener, error)) {
	listener, err := listen(a.gateway)
	a.mu.Lock()
	defer a.mu.Unlock()
	if err != nil {
		a.listenErr = err
		logging.Linef("app-exec", a.reg.AppID, "cannot listen on %s: %v", a.address(), err)
		return
	}
	a.serving = true
	go func() {
		err := a.server.Serve(listener)
		if err != nil && !errors.Is(err, http.ErrServerClosed) {
			logging.Linef("app-exec", a.reg.AppID, "stand-in on %s stopped: %v", a.address(), err)
		}
		a.mu.Lock()
		a.serving = false
		if err != nil && !errors.Is(err, http.ErrServerClosed) {
			a.listenErr = err
		}
		a.mu.Unlock()
	}()
}

func (a *appServer) listening() bool {
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.serving && !a.closed
}

func (a *appServer) registration() Registration {
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.reg
}

func (a *appServer) setRegistration(reg Registration) {
	a.mu.Lock()
	defer a.mu.Unlock()
	if a.reg.Main != reg.Main {
		a.mainIPs, a.mainAt = nil, time.Time{}
	}
	a.reg = reg
	a.instances = map[string]cachedInstance{}
}

func (a *appServer) status() Status {
	a.mu.Lock()
	defer a.mu.Unlock()
	status := Status{Registration: a.reg, Gateway: a.gateway, Address: a.address(), Listening: a.serving && !a.closed}
	if a.listenErr != nil {
		status.Error = a.listenErr.Error()
	}
	return status
}

// close stops the listener and every command the app started.
func (a *appServer) close() {
	a.mu.Lock()
	a.closed = true
	var conns []net.Conn
	for _, record := range a.execs {
		if record.cancel != nil {
			record.cancel()
		}
		if record.conn != nil {
			conns = append(conns, record.conn)
		}
	}
	a.mu.Unlock()
	ctx, cancel := context.WithTimeout(context.Background(), shutdownTimeout)
	defer cancel()
	if err := a.server.Shutdown(ctx); err != nil {
		_ = a.server.Close()
	}
	for _, conn := range conns {
		_ = conn.Close()
	}
}

// ─── Requests ────────────────────────────────────────────────

func dockerError(w http.ResponseWriter, status int, message string) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(map[string]string{"message": message})
}

func dockerJSON(w http.ResponseWriter, status int, body any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(body)
}

func refused(w http.ResponseWriter) {
	dockerError(w, http.StatusForbidden, "refused: YouEye answers only docker exec in this app's own sidecars")
}

func (a *appServer) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	header := w.Header()
	header.Set("Api-Version", apiVersion)
	header.Set("Docker-Experimental", "false")
	header.Set("Ostype", "linux")
	header.Set("Server", "YouEye")

	if !a.peerIsMain(r.Context(), r.RemoteAddr) {
		dockerError(w, http.StatusForbidden, "refused: only the app's main container may use its Docker API")
		return
	}
	path := r.URL.Path
	if match := versionPrefix.FindStringSubmatch(path); match != nil {
		path = match[1]
	}

	switch {
	case path == "/_ping" && (r.Method == http.MethodGet || r.Method == http.MethodHead):
		header.Set("Content-Type", "text/plain; charset=utf-8")
		header.Set("Cache-Control", "no-cache, no-store, must-revalidate")
		w.WriteHeader(http.StatusOK)
		if r.Method == http.MethodGet {
			_, _ = io.WriteString(w, "OK")
		}
	case path == "/version" && r.Method == http.MethodGet:
		dockerJSON(w, http.StatusOK, map[string]any{
			"ApiVersion": apiVersion, "MinAPIVersion": apiVersion, "Version": "youeye", "Os": "linux",
			"Components": []any{},
		})
	case inspectPath.MatchString(path) && r.Method == http.MethodGet:
		a.inspectContainer(w, r, inspectPath.FindStringSubmatch(path)[1])
	case execCreatePath.MatchString(path) && r.Method == http.MethodPost:
		a.createExec(w, r, execCreatePath.FindStringSubmatch(path)[1])
	case execPath.MatchString(path):
		match := execPath.FindStringSubmatch(path)
		switch {
		case match[2] == "start" && r.Method == http.MethodPost:
			a.startExec(w, r, match[1])
		case match[2] == "json" && r.Method == http.MethodGet:
			a.inspectExec(w, match[1])
		default:
			refused(w)
		}
	default:
		refused(w)
	}
}

// peerIsMain reports whether the connection comes from the app's main container: from an address of main's NIC on
// the app's own network (reg.Network), never from one of main's other NICs. An app on the home network has
// `lan0` on `yelan` too; a machine on the LAN can take that address and route to the gateway through the box, so it
// is never trusted. The app's NIC filters (MAC and IPv4) keep its sidecars from taking main's address; other apps
// cannot reach this gateway (their egress ACL rejects every app pool but their own).
func (a *appServer) peerIsMain(ctx context.Context, remote string) bool {
	host, _, err := net.SplitHostPort(remote)
	if err != nil {
		return false
	}
	a.mu.Lock()
	main, network := a.reg.Main, a.reg.Network
	ips, at := a.mainIPs, a.mainAt
	a.mu.Unlock()
	if time.Since(at) < peerCacheTTL && contains(ips, host) {
		return true
	}
	if time.Since(at) < peerRefreshEvery {
		return false
	}
	lookup, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	instance, err := a.runtime.Instance(lookup, main)
	a.mu.Lock()
	defer a.mu.Unlock()
	a.mainAt = time.Now()
	if err != nil || ownedBy(instance.Config, a.reg) != "" || a.reg.Main != main || a.reg.Network != network {
		a.mainIPs = nil
		return false
	}
	a.mainIPs = instance.IPv4On(network)
	return contains(a.mainIPs, host)
}

func contains(values []string, value string) bool {
	for _, candidate := range values {
		if candidate == value {
			return true
		}
	}
	return false
}

// sidecar returns the instance for a name the app uses, checking it is still the app's.
func (a *appServer) sidecar(ctx context.Context, name string, fresh bool) (Instance, bool, error) {
	a.mu.Lock()
	instanceName, ok := a.reg.Sidecars[name]
	reg := a.reg
	cached, hit := a.instances[instanceName]
	a.mu.Unlock()
	if !ok {
		return Instance{}, false, nil
	}
	if hit && !fresh && time.Since(cached.at) < instanceCacheTTL {
		return cached.instance, true, nil
	}
	lookup, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	instance, err := a.runtime.Instance(lookup, instanceName)
	if err != nil {
		return Instance{}, true, err
	}
	if why := ownedBy(instance.Config, reg); why != "" {
		return Instance{}, false, nil
	}
	a.mu.Lock()
	a.instances[instanceName] = cachedInstance{instance: instance, at: time.Now()}
	a.mu.Unlock()
	return instance, true, nil
}

func (a *appServer) inspectContainer(w http.ResponseWriter, r *http.Request, name string) {
	instance, ok, err := a.sidecar(r.Context(), name, false)
	if !ok {
		refused(w)
		return
	}
	if errors.Is(err, ErrNotFound) {
		dockerError(w, http.StatusNotFound, "No such container: "+name)
		return
	}
	if err != nil {
		dockerError(w, http.StatusInternalServerError, "cannot read container "+name)
		return
	}
	dockerJSON(w, http.StatusOK, map[string]any{
		"Id":     name,
		"Name":   "/" + name,
		"Config": map[string]any{"Tty": false},
		"State":  map[string]any{"Running": instance.Running, "Paused": false, "Restarting": false},
	})
}

// readBody reads a JSON object of at most maxBody bytes, refusing keys outside allowed.
func readBody(r *http.Request, allowed map[string]bool, into any) error {
	data, err := io.ReadAll(io.LimitReader(r.Body, maxBody+1))
	if err != nil {
		return err
	}
	if len(data) > maxBody {
		return errors.New("request body too large")
	}
	var keys map[string]json.RawMessage
	if err := json.Unmarshal(data, &keys); err != nil {
		return errors.New("request body is not a JSON object")
	}
	for key := range keys {
		if !allowed[key] {
			return fmt.Errorf("%s is not supported", key)
		}
	}
	if raw, ok := keys["ConsoleSize"]; ok && string(raw) != "null" && string(raw) != "[0,0]" {
		return errors.New("ConsoleSize is not supported")
	}
	return json.Unmarshal(data, into)
}

func validExec(spec execCreate) error {
	switch {
	case spec.Tty:
		return errors.New("Tty is not supported")
	case spec.Privileged:
		return errors.New("Privileged is not supported")
	case spec.Detach:
		return errors.New("Detach is not supported")
	case spec.DetachKeys != "":
		return errors.New("DetachKeys is not supported")
	case len(spec.Cmd) == 0:
		return errors.New("Cmd is required")
	case !ValidUser(spec.User):
		return errors.New("invalid User")
	case spec.WorkingDir != "" && (!strings.HasPrefix(spec.WorkingDir, "/") || len(spec.WorkingDir) > 4096 || strings.ContainsRune(spec.WorkingDir, 0)):
		return errors.New("WorkingDir must be an absolute path")
	case len(spec.Env) > maxEnv:
		return errors.New("too many Env entries")
	}
	for _, part := range spec.Cmd {
		if strings.ContainsRune(part, 0) {
			return errors.New("Cmd contains a NUL byte")
		}
	}
	for _, variable := range spec.Env {
		name, _, ok := strings.Cut(variable, "=")
		if !ok || !envName.MatchString(name) || strings.ContainsRune(variable, 0) {
			return errors.New("Env entries are NAME=value")
		}
	}
	return nil
}

func newExecID() (string, error) {
	var raw [32]byte
	if _, err := rand.Read(raw[:]); err != nil {
		return "", err
	}
	return hex.EncodeToString(raw[:]), nil
}

// sweepLocked forgets exec records past their TTL.
func (a *appServer) sweepLocked(now time.Time) {
	for id, record := range a.execs {
		if record.running {
			continue
		}
		since := record.created
		if !record.finished.IsZero() {
			since = record.finished
		}
		if now.Sub(since) > execRecordTTL {
			delete(a.execs, id)
		}
	}
}

func (a *appServer) createExec(w http.ResponseWriter, r *http.Request, name string) {
	a.mu.Lock()
	_, listed := a.reg.Sidecars[name]
	a.mu.Unlock()
	if !listed {
		refused(w)
		return
	}
	var spec execCreate
	if err := readBody(r, execCreateKeys, &spec); err != nil {
		dockerError(w, http.StatusForbidden, "refused: "+err.Error())
		return
	}
	if err := validExec(spec); err != nil {
		dockerError(w, http.StatusForbidden, "refused: "+err.Error())
		return
	}
	instance, ok, err := a.sidecar(r.Context(), name, true)
	if !ok {
		refused(w)
		return
	}
	if errors.Is(err, ErrNotFound) {
		dockerError(w, http.StatusNotFound, "No such container: "+name)
		return
	}
	if err != nil {
		dockerError(w, http.StatusInternalServerError, "cannot read container "+name)
		return
	}
	if !instance.Running {
		dockerError(w, http.StatusConflict, fmt.Sprintf("container %s is not running", name))
		return
	}
	id, err := newExecID()
	if err != nil {
		dockerError(w, http.StatusInternalServerError, "cannot create exec")
		return
	}
	a.mu.Lock()
	a.sweepLocked(time.Now())
	if len(a.execs) >= maxExecRecords {
		a.mu.Unlock()
		dockerError(w, http.StatusServiceUnavailable, "too many execs")
		return
	}
	a.execs[id] = &execRecord{id: id, sidecar: name, instance: instance.Name, spec: spec, created: time.Now()}
	a.mu.Unlock()
	dockerJSON(w, http.StatusCreated, map[string]string{"Id": id})
}

func (a *appServer) inspectExec(w http.ResponseWriter, id string) {
	a.mu.Lock()
	record := a.execs[id]
	if record == nil {
		a.mu.Unlock()
		dockerError(w, http.StatusNotFound, "No such exec instance: "+id)
		return
	}
	body := map[string]any{
		"ID":          record.id,
		"Running":     record.running,
		"ExitCode":    record.exitCode,
		"ContainerID": record.sidecar,
		"OpenStdin":   record.spec.AttachStdin,
		"OpenStdout":  record.spec.AttachStdout,
		"OpenStderr":  record.spec.AttachStderr,
		"CanRemove":   false,
		"DetachKeys":  "",
		"Pid":         record.pid,
		"ProcessConfig": map[string]any{
			"tty":        false,
			"entrypoint": record.spec.Cmd[0],
			"arguments":  record.spec.Cmd[1:],
			"privileged": false,
			"user":       record.spec.User,
		},
	}
	a.mu.Unlock()
	dockerJSON(w, http.StatusOK, body)
}

type execStart struct {
	Detach bool `json:"Detach"`
	Tty    bool `json:"Tty"`
}

func (a *appServer) startExec(w http.ResponseWriter, r *http.Request, id string) {
	a.mu.Lock()
	record := a.execs[id]
	a.mu.Unlock()
	if record == nil {
		dockerError(w, http.StatusNotFound, "No such exec instance: "+id)
		return
	}
	var start execStart
	if err := readBody(r, execStartKeys, &start); err != nil {
		dockerError(w, http.StatusForbidden, "refused: "+err.Error())
		return
	}
	if start.Detach || start.Tty {
		dockerError(w, http.StatusForbidden, "refused: only attached, non-TTY execs are supported")
		return
	}
	instance, ok, err := a.sidecar(r.Context(), record.sidecar, true)
	if !ok {
		refused(w)
		return
	}
	if err != nil {
		dockerError(w, http.StatusInternalServerError, "cannot read container "+record.sidecar)
		return
	}
	if instance.Name != record.instance {
		refused(w)
		return
	}
	if !instance.Running {
		dockerError(w, http.StatusConflict, fmt.Sprintf("container %s is not running", record.sidecar))
		return
	}
	identity, err := ResolveUser(r.Context(), a.runtime, instance, record.spec.User)
	if err != nil {
		dockerError(w, http.StatusInternalServerError, err.Error())
		return
	}
	cwd := record.spec.WorkingDir
	if cwd == "" {
		cwd = instance.Config["oci.cwd"]
	}
	if cwd == "" {
		cwd = "/"
	}

	ctx, cancel := context.WithCancel(context.Background())
	a.mu.Lock()
	if a.closed {
		a.mu.Unlock()
		cancel()
		dockerError(w, http.StatusServiceUnavailable, "the stand-in is closing")
		return
	}
	if record.started {
		a.mu.Unlock()
		cancel()
		dockerError(w, http.StatusConflict, "exec "+id+" has already been started")
		return
	}
	if a.running >= maxRunning {
		a.mu.Unlock()
		cancel()
		dockerError(w, http.StatusServiceUnavailable, "too many running execs")
		return
	}
	record.started, record.running, record.cancel = true, true, cancel
	a.running++
	a.mu.Unlock()

	env := append([]string{"HOME=" + identity.Home}, record.spec.Env...)
	cmd := a.runtime.Command(ctx, ExecSpec{
		Instance: instance.Name, UID: identity.UID, GID: identity.GID, Cwd: cwd, Env: env, Argv: record.spec.Cmd,
	})
	cmd.Cancel = func() error { return cmd.Process.Signal(syscall.SIGTERM) }
	cmd.WaitDelay = stopGrace

	conn, buffered, err := hijack(w, r)
	if err != nil {
		a.finish(record, 126, nil)
		return
	}
	a.mu.Lock()
	record.conn = conn
	a.mu.Unlock()
	a.run(record, cmd, conn, buffered)
}

// hijack takes the connection over and answers as Docker does: `101 UPGRADED` when the client asked to upgrade (the
// Docker CLI does), else `200 OK`; then the multiplexed stream.
func hijack(w http.ResponseWriter, r *http.Request) (net.Conn, *bufio.ReadWriter, error) {
	hijacker, ok := w.(http.Hijacker)
	if !ok {
		dockerError(w, http.StatusInternalServerError, "cannot attach")
		return nil, nil, errors.New("response cannot be hijacked")
	}
	conn, buffered, err := hijacker.Hijack()
	if err != nil {
		return nil, nil, err
	}
	_ = conn.SetDeadline(time.Time{})
	var head strings.Builder
	if strings.EqualFold(r.Header.Get("Upgrade"), "tcp") && strings.Contains(strings.ToLower(r.Header.Get("Connection")), "upgrade") {
		head.WriteString("HTTP/1.1 101 UPGRADED\r\nContent-Type: application/vnd.docker.multiplexed-stream\r\nConnection: Upgrade\r\nUpgrade: tcp\r\n")
	} else {
		head.WriteString("HTTP/1.1 200 OK\r\nContent-Type: application/vnd.docker.multiplexed-stream\r\n")
	}
	head.WriteString("Api-Version: " + apiVersion + "\r\n\r\n")
	if _, err := io.WriteString(conn, head.String()); err != nil {
		conn.Close()
		return nil, nil, err
	}
	return conn, buffered, nil
}

// frameWriter writes one stream of the multiplexed protocol: an 8-byte header (stream, 0, 0, 0, size big-endian)
// before each chunk.
type frameWriter struct {
	mu     *sync.Mutex
	conn   net.Conn
	stream byte
	failed func()
}

func (f frameWriter) Write(data []byte) (int, error) {
	header := [8]byte{f.stream}
	binary.BigEndian.PutUint32(header[4:], uint32(len(data)))
	f.mu.Lock()
	defer f.mu.Unlock()
	if _, err := f.conn.Write(append(header[:], data...)); err != nil {
		f.failed()
		return 0, err
	}
	return len(data), nil
}

func (a *appServer) run(record *execRecord, cmd *exec.Cmd, conn net.Conn, buffered *bufio.ReadWriter) {
	defer conn.Close()
	var writeMu sync.Mutex
	stop := func() { record.cancel() }
	var stdout, stderr io.Writer = io.Discard, io.Discard
	if record.spec.AttachStdout {
		stdout = frameWriter{mu: &writeMu, conn: conn, stream: 1, failed: stop}
	}
	if record.spec.AttachStderr {
		stderr = frameWriter{mu: &writeMu, conn: conn, stream: 2, failed: stop}
	}
	cmd.Stdout, cmd.Stderr = stdout, stderr
	stdin, err := cmd.StdinPipe()
	if err == nil {
		err = cmd.Start()
	}
	if err != nil {
		_, _ = stderr.Write([]byte("cannot run the command: " + err.Error() + "\n"))
		a.finish(record, 126, conn)
		return
	}
	a.mu.Lock()
	record.pid = cmd.Process.Pid
	a.mu.Unlock()

	if record.spec.AttachStdin {
		go func() {
			// The client half-closes after its stdin ends; then the command's stdin ends too. Any other read
			// failure means the client went away: stop the command.
			_, err := io.Copy(stdin, buffered.Reader)
			stdin.Close()
			if err != nil && !errors.Is(err, net.ErrClosed) {
				stop()
			}
		}()
	} else {
		stdin.Close()
		go func() {
			// Nothing to read, but a reset connection still stops the command.
			_, err := io.Copy(io.Discard, buffered.Reader)
			if err != nil && !errors.Is(err, net.ErrClosed) {
				stop()
			}
		}()
	}

	waitErr := cmd.Wait()
	code := 0
	if waitErr != nil {
		var exitErr *exec.ExitError
		if errors.As(waitErr, &exitErr) {
			code = exitErr.ExitCode()
			if status, ok := exitErr.Sys().(syscall.WaitStatus); ok && status.Signaled() {
				code = 128 + int(status.Signal())
			}
		} else {
			code = 126
		}
	}
	a.finish(record, code, conn)
}

// finish records the exit code, then closes the stream so the client reads to its end.
func (a *appServer) finish(record *execRecord, code int, conn net.Conn) {
	a.mu.Lock()
	record.exitCode = &code
	record.running = false
	record.finished = time.Now()
	record.conn = nil
	if record.cancel != nil {
		record.cancel()
	}
	a.running--
	a.mu.Unlock()
	if tcp, ok := conn.(interface{ CloseWrite() error }); ok && conn != nil {
		_ = tcp.CloseWrite()
	}
}
