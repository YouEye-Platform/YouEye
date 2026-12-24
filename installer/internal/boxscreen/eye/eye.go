// Package eye draws the YouEye eye (the symbol of the YouEye logo kit) from
// its shapes, at any size, and plays the kit's "Look around" loop.
package eye

import (
	"image"
	"image/color"
	"math"
	"time"
)

// The logo kit's colours.
var (
	Mint  = color.RGBA{0x13, 0xB3, 0x8A, 0xFF}
	Ink   = color.RGBA{0x1B, 0x1B, 0x2F, 0xFF}
	White = color.RGBA{0xFF, 0xFF, 0xFF, 0xFF}
	// Black is what is around the eye while the box starts.
	Black = color.RGBA{0, 0, 0, 0xFF}
)

// Loop is how long "Look around" takes; it begins and ends in the resting pose.
const Loop = 5200 * time.Millisecond

// Pose is where the pupil looks (LX, LY: -1..1 from the middle) and how far
// the lids are closed (0 open, 1 closed).
type Pose struct{ LX, LY, Lid float64 }

// Rest is the symbol's own pose, looking up and to the right.
var Rest = Pose{LX: 0.27, LY: -0.27}

type key struct{ at, value float64 }

// The key times of the kit's "Look around", in seconds.
var (
	lookX = []key{{0, Rest.LX}, {0.6, Rest.LX}, {0.85, -0.75}, {1.8, -0.75}, {2.05, 0.75}, {3.0, 0.75}, {3.25, 0}, {3.9, 0}, {4.15, Rest.LX}}
	lookY = []key{{0, Rest.LY}, {0.6, Rest.LY}, {0.85, -0.2}, {1.8, -0.2}, {2.05, 0.3}, {3.0, 0.3}, {3.25, 0.7}, {3.9, 0.7}, {4.15, Rest.LY}}
	blink = []key{{0, 0}, {2.35, 0}, {2.42, 1}, {2.5, 0}}
)

// track is the value at t; every segment eases in and out along a cosine.
func track(keys []key, t float64) float64 {
	if t <= keys[0].at {
		return keys[0].value
	}
	for index := 1; index < len(keys); index++ {
		from, to := keys[index-1], keys[index]
		if t <= to.at {
			if to.value == from.value {
				return to.value
			}
			k := (t - from.at) / (to.at - from.at)
			return from.value + (to.value-from.value)*(0.5-0.5*math.Cos(math.Pi*k))
		}
	}
	return keys[len(keys)-1].value
}

// At is the pose after elapsed time of the loop, which repeats.
func At(elapsed time.Duration) Pose {
	if elapsed < 0 {
		return Rest
	}
	t := (elapsed % Loop).Seconds()
	return Pose{LX: track(lookX, t), LY: track(lookY, t), Lid: track(blink, t)}
}

// The eye in a box of 200: the frame's thickness and outer corner radius, the
// window inside it, the pupil and its catchlight.
const (
	box    = 200.0
	frame  = 32.0
	corner = 52.0
	window = box - 2*frame
	// The symbol's own window corner.
	windowCorner = 24.0
	pupil        = 40.0
	catchlight   = pupil * 0.28
	catchOffset  = pupil * 0.35
	reach        = window/2 - pupil*0.55
	lashInset    = window * 0.16
	lashHeight   = window * 0.075
)

// Size is the eye's side on a screen of that height: 22% of it, never under
// 240 pixels, and never more than the screen's shorter side.
func Size(width, height int) int {
	size := height * 22 / 100
	if size < 240 {
		size = 240
	}
	return min(size, width, height)
}

// Square is where the eye stands on a screen: in the middle.
func Square(width, height int) image.Rectangle {
	size := Size(width, height)
	corner := image.Pt((width-size)/2, (height-size)/2)
	return image.Rectangle{Min: corner, Max: corner.Add(image.Pt(size, size))}
}

// Drawing is the eye at one size: what never moves is worked out once, so that
// a picture of the loop costs only the part that changed.
type Drawing struct {
	size    int
	scale   float64
	picture *image.RGBA
	inner   []float32 // how much of each pixel the window covers
	still   *image.RGBA
	pose    Pose
}

// New draws the eye in its resting pose, size by size pixels on black.
func New(size int) *Drawing {
	drawing := &Drawing{size: size, scale: float64(size) / box, inner: make([]float32, size*size),
		picture: image.NewRGBA(image.Rect(0, 0, size, size)), still: image.NewRGBA(image.Rect(0, 0, size, size))}
	for y := 0; y < size; y++ {
		fy := (float64(y) + 0.5) / drawing.scale
		for x := 0; x < size; x++ {
			fx := (float64(x) + 0.5) / drawing.scale
			outer := cover(roundedBox(fx, fy, box/2, corner), drawing.scale)
			drawing.inner[y*size+x] = float32(cover(roundedBox(fx, fy, window/2, windowCorner), drawing.scale))
			drawing.still.SetRGBA(x, y, color.RGBA{round(float64(Mint.R) * outer), round(float64(Mint.G) * outer), round(float64(Mint.B) * outer), 0xFF})
		}
	}
	copy(drawing.picture.Pix, drawing.still.Pix)
	drawing.pose = Rest
	drawing.draw(drawing.windowArea(), Rest)
	return drawing
}

// Picture is the eye in its present pose.
func (drawing *Drawing) Picture() *image.RGBA { return drawing.picture }

// Move draws the eye in another pose and returns the part that changed (empty
// when the pose is the present one).
func (drawing *Drawing) Move(pose Pose) image.Rectangle {
	if pose == drawing.pose {
		return image.Rectangle{}
	}
	area := drawing.windowArea()
	if pose.Lid == 0 && drawing.pose.Lid == 0 {
		area = drawing.pupilArea(pose).Union(drawing.pupilArea(drawing.pose)).Intersect(area)
	}
	drawing.pose = pose
	drawing.draw(area, pose)
	return area
}

func (drawing *Drawing) area(x0, y0, x1, y1 float64) image.Rectangle {
	return image.Rect(int(math.Floor(x0*drawing.scale))-1, int(math.Floor(y0*drawing.scale))-1,
		int(math.Ceil(x1*drawing.scale))+1, int(math.Ceil(y1*drawing.scale))+1).Intersect(drawing.picture.Rect)
}

func (drawing *Drawing) windowArea() image.Rectangle {
	return drawing.area(frame, frame, box-frame, box-frame)
}

func (drawing *Drawing) pupilArea(pose Pose) image.Rectangle {
	x, y := box/2+pose.LX*reach, box/2+pose.LY*reach
	return drawing.area(x-pupil, y-pupil, x+pupil, y+pupil)
}

func (drawing *Drawing) draw(area image.Rectangle, pose Pose) {
	scale := drawing.scale
	lid := math.Max(0, math.Min(1, pose.Lid))
	closed := lid > 0.97
	lidHeight := lid * window / 2
	if closed {
		lidHeight = window
	}
	px, py := box/2+pose.LX*reach, box/2+pose.LY*reach
	for y := area.Min.Y; y < area.Max.Y; y++ {
		fy := (float64(y) + 0.5) / scale
		for x := area.Min.X; x < area.Max.X; x++ {
			inner := float64(drawing.inner[y*drawing.size+x])
			at := drawing.picture.PixOffset(x, y)
			pixel, still := drawing.picture.Pix[at:at+3:at+3], drawing.still.Pix[at:at+3:at+3]
			if inner == 0 {
				copy(pixel, still)
				continue
			}
			fx := (float64(x) + 0.5) / scale
			w := [3]float64{255, 255, 255}
			mix(&w, Ink, disc(fx-px, fy-py, pupil, scale))
			mix(&w, White, disc(fx-px-catchOffset, fy-py+catchOffset, catchlight, scale))
			if lidHeight > 0 {
				mix(&w, Mint, cover(math.Min(fy-frame, box-frame-fy)-lidHeight, scale))
			}
			if closed {
				// The closed lids' line, with round ends.
				dx := math.Max(0, math.Abs(fx-box/2)-(window/2-lashInset))
				mix(&w, Ink, disc(dx, fy-box/2, lashHeight/2, scale))
			}
			for index := range pixel {
				pixel[index] = round(float64(still[index]) + (w[index]-float64(still[index]))*inner)
			}
		}
	}
}

// disc is how much of the pixel at that distance from its middle a disc covers.
func disc(dx, dy, radius, scale float64) float64 {
	square, edge := dx*dx+dy*dy, 0.5/scale
	if far := radius + edge; square >= far*far {
		return 0
	}
	if near := radius - edge; near > 0 && square <= near*near {
		return 1
	}
	return cover(math.Sqrt(square)-radius, scale)
}

func round(value float64) uint8 { return uint8(value + 0.5) }

func mix(base *[3]float64, top color.RGBA, amount float64) {
	if amount <= 0 {
		return
	}
	for index, value := range [3]uint8{top.R, top.G, top.B} {
		base[index] += (float64(value) - base[index]) * amount
	}
}

// cover turns a distance to a shape's edge (negative inside, in units of the
// box of 200) into the covered part of the pixel.
func cover(distance, scale float64) float64 {
	return math.Max(0, math.Min(1, 0.5-distance*scale))
}

// roundedBox is the distance to a square with round corners around the middle.
func roundedBox(x, y, half, radius float64) float64 {
	dx, dy := math.Abs(x-box/2)-half+radius, math.Abs(y-box/2)-half+radius
	return math.Hypot(math.Max(dx, 0), math.Max(dy, 0)) + math.Min(math.Max(dx, dy), 0) - radius
}
