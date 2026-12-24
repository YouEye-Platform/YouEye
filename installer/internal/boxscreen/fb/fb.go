// Package fb writes pictures to the kernel's framebuffer. The virtual console
// they are shown on stays in text mode with its cursor hidden: in graphics mode
// the kernel refuses Ctrl+Alt+F2 unless a program answers for every switch, and
// a hung one would lock the keyboard out of the terminal.
package fb

import (
	"errors"
	"fmt"
	"image"
	"os"
	"syscall"
	"unsafe"
)

// Device is the first framebuffer: the firmware's from the kernel's start,
// the GPU driver's once that is loaded.
const Device = "/dev/fb0"

// linux/fb.h.
const (
	ioctlGetVar = 0x4600
	ioctlGetFix = 0x4602
)

type bitfield struct{ Offset, Length, MSBRight uint32 }

type fixInfo struct {
	ID                             [16]byte
	SmemStart                      uintptr
	SmemLen, Type, TypeAux, Visual uint32
	XPanStep, YPanStep, YWrapStep  uint16
	LineLength                     uint32
	MMIOStart                      uintptr
	MMIOLen, Accel                 uint32
	Capabilities                   uint16
	Reserved                       [2]uint16
}

type varInfo struct {
	XRes, YRes, XResVirtual, YResVirtual uint32
	XOffset, YOffset                     uint32
	BitsPerPixel, Grayscale              uint32
	Red, Green, Blue, Transp             bitfield
	NonStd, Activate, Height, Width      uint32
	AccelFlags, PixClock                 uint32
	LeftMargin, RightMargin, UpperMargin uint32
	LowerMargin, HSyncLen, VSyncLen      uint32
	Sync, VMode, Rotate, Colorspace      uint32
	Reserved                             [4]uint32
}

// Info says which framebuffer this is and how its pixels lie. Two values are
// equal only for the same framebuffer in the same mode.
type Info struct {
	Name             string
	Width, Height    int
	XOffset, YOffset int
	Bits             int // per pixel: 16, 24 or 32
	Stride           int // bytes per row, as the kernel reports it
	Size             int // bytes of memory
	Red, Green, Blue Channel
	// The device node: a driver that comes back after a reset has a new one.
	inode uint64
	made  syscall.Timespec
}

// Channel is where a colour's bits lie in a pixel.
type Channel struct{ Offset, Length uint32 }

// Usable says whether pictures can be written to it.
func (info Info) Usable() error {
	for _, channel := range []Channel{info.Red, info.Green, info.Blue} {
		if channel.Length == 0 || channel.Length > 8 || channel.Offset+channel.Length > uint32(info.Bits) {
			return fmt.Errorf("framebuffer %q has a pixel layout this program does not know", info.Name)
		}
	}
	bytes := info.Bits / 8
	if info.Bits != 16 && info.Bits != 24 && info.Bits != 32 {
		return fmt.Errorf("framebuffer %q has %d bits per pixel", info.Name, info.Bits)
	}
	if info.Width < 1 || info.Height < 1 || info.Width > 1<<14 || info.Height > 1<<14 || info.Stride < (info.XOffset+info.Width)*bytes {
		return fmt.Errorf("framebuffer %q reports a size of %dx%d", info.Name, info.Width, info.Height)
	}
	if info.Size > 0 && (info.YOffset+info.Height)*info.Stride > info.Size {
		return fmt.Errorf("framebuffer %q is smaller than its picture", info.Name)
	}
	return nil
}

// Frame is an open framebuffer. Open it for one paint and close it again: the
// GPU driver replaces the firmware's, and an old one must not be held.
type Frame struct {
	Info
	file *os.File
}

// ioctlPointer takes the pointer itself: only inside the system call's own
// expression may it become a number, or the kernel could write to memory the
// runtime has moved.
func ioctlPointer(fd, request uintptr, argument unsafe.Pointer) error {
	for {
		_, _, errno := syscall.Syscall(syscall.SYS_IOCTL, fd, request, uintptr(argument))
		if errno == syscall.EINTR {
			continue
		}
		if errno != 0 {
			return errno
		}
		return nil
	}
}

// Open opens the framebuffer and reads what it is.
func Open(path string) (*Frame, error) {
	file, err := os.OpenFile(path, os.O_RDWR, 0)
	if err != nil {
		return nil, err
	}
	frame := &Frame{file: file}
	var fix fixInfo
	var raw varInfo
	if err := ioctlPointer(file.Fd(), ioctlGetFix, unsafe.Pointer(&fix)); err != nil {
		file.Close()
		return nil, fmt.Errorf("read the framebuffer: %w", err)
	}
	if err := ioctlPointer(file.Fd(), ioctlGetVar, unsafe.Pointer(&raw)); err != nil {
		file.Close()
		return nil, fmt.Errorf("read the framebuffer's mode: %w", err)
	}
	name := fix.ID[:]
	for index, value := range name {
		if value == 0 {
			name = name[:index]
			break
		}
	}
	frame.Info = Info{
		Name: string(name), Width: int(raw.XRes), Height: int(raw.YRes), XOffset: int(raw.XOffset), YOffset: int(raw.YOffset),
		Bits: int(raw.BitsPerPixel), Stride: int(fix.LineLength), Size: int(fix.SmemLen),
		Red: Channel{raw.Red.Offset, raw.Red.Length}, Green: Channel{raw.Green.Offset, raw.Green.Length}, Blue: Channel{raw.Blue.Offset, raw.Blue.Length},
	}
	var stat syscall.Stat_t
	if syscall.Fstat(int(file.Fd()), &stat) == nil {
		frame.inode, frame.made = stat.Ino, stat.Ctim
	}
	return frame, nil
}

func (frame *Frame) Close() error { return frame.file.Close() }

// Describe says which framebuffer it is.
func (frame *Frame) Describe() Info { return frame.Info }

// Paint writes area of the picture at the same place of the screen, row by row.
func (frame *Frame) Paint(picture *image.RGBA, area image.Rectangle, at image.Point) error {
	if err := frame.Usable(); err != nil {
		return err
	}
	return paint(frame.Info, picture, area, at, func(row []byte, offset int64) error {
		_, err := frame.file.WriteAt(row, offset)
		return err
	})
}

// paint converts area of the picture to the framebuffer's pixels and writes it
// with the picture's own corner at that point of the screen. Whole rows
// without padding go in one write.
func paint(info Info, picture *image.RGBA, area image.Rectangle, at image.Point, write func([]byte, int64) error) error {
	shift := at.Sub(picture.Rect.Min)
	area = area.Intersect(picture.Rect)
	area = area.Add(shift).Intersect(image.Rect(0, 0, info.Width, info.Height)).Sub(shift)
	if area.Empty() {
		return nil
	}
	pixel := info.Bits / 8
	rowBytes := area.Dx() * pixel
	whole := rowBytes == info.Stride && info.XOffset == 0
	rows := 1
	if whole {
		rows = area.Dy()
	}
	buffer := make([]byte, rowBytes*rows)
	for y := area.Min.Y; y < area.Max.Y; y += rows {
		for line := 0; line < rows; line++ {
			source := picture.Pix[picture.PixOffset(area.Min.X, y+line):]
			encode(info, buffer[line*rowBytes:(line+1)*rowBytes], source)
		}
		target := image.Pt(area.Min.X, y).Add(shift)
		offset := int64(target.Y+info.YOffset)*int64(info.Stride) + int64(target.X+info.XOffset)*int64(pixel)
		if err := write(buffer, offset); err != nil {
			return fmt.Errorf("write the framebuffer: %w", err)
		}
	}
	return nil
}

// encode turns RGBA pixels into the framebuffer's (little-endian) ones.
func encode(info Info, row, source []byte) {
	pixel := info.Bits / 8
	for from, to := 0, 0; to < len(row); from, to = from+4, to+pixel {
		value := uint32(source[from]>>(8-info.Red.Length))<<info.Red.Offset |
			uint32(source[from+1]>>(8-info.Green.Length))<<info.Green.Offset |
			uint32(source[from+2]>>(8-info.Blue.Length))<<info.Blue.Offset
		for index := 0; index < pixel; index++ {
			row[to+index] = byte(value >> (8 * index))
		}
	}
}

// Read returns what is on the screen now.
func (frame *Frame) Read() (*image.RGBA, error) {
	if err := frame.Usable(); err != nil {
		return nil, err
	}
	info := frame.Info
	picture := image.NewRGBA(image.Rect(0, 0, info.Width, info.Height))
	pixel := info.Bits / 8
	row := make([]byte, info.Width*pixel)
	for y := 0; y < info.Height; y++ {
		offset := int64(y+info.YOffset)*int64(info.Stride) + int64(info.XOffset)*int64(pixel)
		if _, err := frame.file.ReadAt(row, offset); err != nil {
			return nil, fmt.Errorf("read the framebuffer: %w", err)
		}
		decode(info, picture.Pix[y*picture.Stride:], row)
	}
	return picture, nil
}

func decode(info Info, target, row []byte) {
	pixel := info.Bits / 8
	channel := func(value uint32, where Channel) byte {
		limit := uint32(1)<<where.Length - 1
		return byte((value >> where.Offset & limit) * 255 / limit)
	}
	for from, to := 0, 0; from < len(row); from, to = from+pixel, to+4 {
		var value uint32
		for index := 0; index < pixel; index++ {
			value |= uint32(row[from+index]) << (8 * index)
		}
		target[to], target[to+1], target[to+2], target[to+3] = channel(value, info.Red), channel(value, info.Green), channel(value, info.Blue), 0xFF
	}
}

// Row reads width pixels of one row, as they lie in memory.
func (frame *Frame) Row(y, x, width int) ([]byte, error) {
	info, pixel := frame.Info, frame.Bits/8
	row := make([]byte, width*pixel)
	_, err := frame.file.ReadAt(row, int64(y+info.YOffset)*int64(info.Stride)+int64(x+info.XOffset)*int64(pixel))
	return row, err
}

// Missing says whether an error means that the box has no framebuffer (yet).
func Missing(err error) bool {
	return errors.Is(err, os.ErrNotExist) || errors.Is(err, syscall.ENODEV) || errors.Is(err, syscall.ENXIO)
}
