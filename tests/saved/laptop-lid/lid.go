//go:build ignore

// lid is a stand-in for a laptop's lid, for tests on a virtual machine; it is never shipped. It makes an input
// device with nothing but a lid switch and shuts or opens it on command:
//
//	go build -o lid tests/saved/laptop-lid/lid.go   # then, as root on the test box:
//	modprobe uinput
//	systemd-run --unit=lid /path/to/lid /run/lid
//	echo shut > /run/lid      # or: open, quit (the device goes away)
package main

import (
	"bufio"
	"encoding/binary"
	"fmt"
	"os"
	"strings"
	"syscall"
	"unsafe"
)

const (
	uiSetEvBit   = 0x40045564
	uiSetSwBit   = 0x4004556d
	uiDevSetup   = 0x405c5503
	uiDevCreate  = 0x5501
	uiDevDestroy = 0x5502

	evSyn, evSw, swLid = 0, 5, 0
)

func main() {
	if len(os.Args) != 2 {
		fail("usage: lid <pipe>")
	}
	device, err := os.OpenFile("/dev/uinput", os.O_WRONLY, 0)
	check(err)
	control(device, uiSetEvBit, evSw)
	control(device, uiSetSwBit, swLid)
	var setup struct {
		bus, vendor, product, version uint16
		name                          [80]byte
		effects                       uint32
	}
	setup.bus = 0x19 // BUS_HOST, as a real lid switch
	copy(setup.name[:], "Test lid switch")
	control(device, uiDevSetup, uintptr(unsafe.Pointer(&setup)))
	control(device, uiDevCreate, 0)
	defer control(device, uiDevDestroy, 0)

	path := os.Args[1]
	_ = os.Remove(path)
	check(syscall.Mkfifo(path, 0600))
	defer os.Remove(path)
	// Opened for writing too, so that it outlives each writer.
	pipe, err := os.OpenFile(path, os.O_RDWR, 0)
	check(err)
	fmt.Println("the lid is there, open")
	for commands := bufio.NewScanner(pipe); commands.Scan(); {
		switch command := strings.TrimSpace(commands.Text()); command {
		case "shut":
			set(device, 1)
		case "open":
			set(device, 0)
		case "quit":
			return
		default:
			fmt.Println("unknown command", command)
			continue
		}
		fmt.Println("lid", commands.Text())
	}
}

func set(device *os.File, shut int32) {
	for _, event := range []struct {
		kind, code uint16
		value      int32
	}{{evSw, swLid, shut}, {evSyn, 0, 0}} {
		raw := make([]byte, 24) // struct input_event; the kernel sets its time
		binary.LittleEndian.PutUint16(raw[16:], event.kind)
		binary.LittleEndian.PutUint16(raw[18:], event.code)
		binary.LittleEndian.PutUint32(raw[20:], uint32(event.value))
		_, err := device.Write(raw)
		check(err)
	}
}

func control(device *os.File, request, argument uintptr) {
	if _, _, errno := syscall.Syscall(syscall.SYS_IOCTL, device.Fd(), request, argument); errno != 0 {
		fail(fmt.Sprintf("uinput request %#x: %v", request, errno))
	}
}

func check(err error) {
	if err != nil {
		fail(err.Error())
	}
}

func fail(message string) {
	fmt.Fprintln(os.Stderr, message)
	os.Exit(1)
}
