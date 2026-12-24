package eye

import (
	"bytes"
	"image"
	"math"
	"testing"
	"time"
)

// Where the pupil's middle is (in the box of 200) and how far the lids are
// closed at these seconds of "Look around", worked out by the logo kit's own
// animation script.
var kit = []struct{ at, x, y, lid float64 }{
	{0, 112.42, 87.58, 0},
	{0.3, 112.42, 87.58, 0},
	{0.7, 96.21, 88.692, 0},
	{0.8, 69.98, 90.493, 0},
	{1.2, 65.5, 90.8, 0},
	{1.9, 89.339, 98.746, 0},
	{2, 127.911, 111.604, 0},
	{2.38, 134.5, 113.8, 0.389},
	{2.42, 134.5, 113.8, 1},
	{2.46, 134.5, 113.8, 0.5},
	{2.7, 134.5, 113.8, 0},
	{3.1, 122.581, 120.157, 0},
	{3.2, 103.294, 130.443, 0},
	{3.6, 100, 132.2, 0},
	{4, 104.291, 116.784, 0},
	{4.1, 111.234, 91.841, 0},
	{4.8, 112.42, 87.58, 0},
	{5.2, 112.42, 87.58, 0},
}

func seconds(value float64) time.Duration { return time.Duration(value * float64(time.Second)) }

// dark says whether the pixel is more ink than anything else.
func dark(picture *image.RGBA, x, y int) bool {
	pixel := picture.RGBAAt(x, y)
	return int(pixel.R)+int(pixel.G)+int(pixel.B) < (int(Ink.R)+int(Ink.G)+int(Ink.B)+3*0xFF)/2 && int(pixel.G) < 0x70
}

// extent is the first and the last dark pixel of a row or a column.
func extent(size int, dark func(int) bool) (int, int) {
	first, last := -1, -1
	for index := 0; index < size; index++ {
		if dark(index) {
			if first < 0 {
				first = index
			}
			last = index
		}
	}
	return first, last + 1
}

func TestTheEyeMovesAsTheKitsAnimation(t *testing.T) {
	for _, size := range []int{240, 475} {
		scale := float64(size) / 200
		drawing := New(size)
		for _, want := range kit {
			drawing.Move(At(seconds(want.at)))
			picture := drawing.Picture()
			if want.lid == 1 {
				// Closed: mint with the lashes' line, nothing white left.
				for y := 0; y < size; y++ {
					for x := 0; x < size; x++ {
						if picture.RGBAAt(x, y).R > 0x80 {
							t.Fatalf("%d px at %.2f s: a white pixel at %d,%d of a closed eye", size, want.at, x, y)
						}
					}
				}
				continue
			}
			near := func(what string, have int, expected float64) {
				if math.Abs(float64(have)-expected*scale) > 2 {
					t.Errorf("%d px at %.2f s: the pupil's %s is at %d, the kit's at %.1f", size, want.at, what, have, expected*scale)
				}
			}
			// Through the pupil's middle, both ways: the window and the lids cut it.
			row, column := int(want.y*scale), int(want.x*scale)
			left, right := extent(size, func(x int) bool { return dark(picture, x, row) })
			near("left edge", left, math.Max(32, want.x-40))
			near("right edge", right, math.Min(168, want.x+40))
			top, bottom := extent(size, func(y int) bool { return dark(picture, column, y) })
			near("upper edge", top, math.Max(32+want.lid*68, want.y-40))
			near("lower edge", bottom, math.Min(168-want.lid*68, want.y+40))
		}
	}
}

func TestTheLoopEndsWhereItBegins(t *testing.T) {
	if At(0) != Rest || At(Loop) != Rest || At(Loop-time.Millisecond) != Rest || At(-time.Second) != Rest {
		t.Fatal("the loop doesn't begin and end in the resting pose")
	}
	still := New(240)
	moved := New(240)
	for at := time.Duration(0); at <= Loop; at += 33 * time.Millisecond {
		before := append([]byte(nil), moved.Picture().Pix...)
		pose := At(at)
		area := moved.Move(pose)
		// What changed is inside the area it names, and a drawing that was moved
		// is the same picture as a fresh one.
		fresh := New(240)
		fresh.Move(pose)
		if !bytes.Equal(fresh.Picture().Pix, moved.Picture().Pix) {
			t.Fatalf("at %v the moved eye differs from a fresh one", at)
		}
		for y := 0; y < 240; y++ {
			for x := 0; x < 240; x++ {
				offset := moved.Picture().PixOffset(x, y)
				if !(image.Pt(x, y).In(area)) && !bytes.Equal(before[offset:offset+4], moved.Picture().Pix[offset:offset+4]) {
					t.Fatalf("at %v pixel %d,%d changed outside %v", at, x, y, area)
				}
			}
		}
	}
	moved.Move(At(Loop))
	if !bytes.Equal(still.Picture().Pix, moved.Picture().Pix) {
		t.Fatal("the picture after a whole loop is not the first one")
	}
	if !moved.Move(Rest).Empty() {
		t.Fatal("an eye that didn't move has a changed part")
	}
}

func TestTheEyesSize(t *testing.T) {
	for _, test := range []struct{ width, height, size int }{
		{800, 600, 240}, {1024, 768, 240}, {1920, 1080, 240}, {3840, 2160, 475}, {1080, 1920, 422}, {200, 100, 100},
	} {
		if have := Size(test.width, test.height); have != test.size {
			t.Errorf("%dx%d: %d, want %d", test.width, test.height, have, test.size)
		}
		square := Square(test.width, test.height)
		if square.Dx() != test.size || square.Dy() != test.size || !square.In(image.Rect(0, 0, test.width, test.height)) {
			t.Errorf("%dx%d: the eye stands at %v", test.width, test.height, square)
		}
	}
}
