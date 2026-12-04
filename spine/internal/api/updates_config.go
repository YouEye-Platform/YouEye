package api

import (
	"bytes"
	"encoding/json"
	"fmt"

	"github.com/youeye-platform/YouEye/spine/internal/autoupdate"
)

// validateUpdatesBlock refuses an `updates:` block (PATCH /api/config) that the nightly jobs could not use: unknown
// keys, a value of the wrong kind, or a window that is not two different "HH:MM" times. The block is stored as
// sent (a foreign block); every key stays optional.
func validateUpdatesBlock(raw interface{}) error {
	encoded, err := json.Marshal(raw)
	if err != nil {
		return fmt.Errorf("updates: %w", err)
	}
	var block autoupdate.Block
	decoder := json.NewDecoder(bytes.NewReader(encoded))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(&block); err != nil {
		return fmt.Errorf("updates must hold only system, apps, window {start, end} and notice_shown: %v", err)
	}
	if block.Window != nil {
		if _, err := autoupdate.ParseWindow(block.Window.Start, block.Window.End); err != nil {
			return fmt.Errorf("updates window %v", err)
		}
	}
	return nil
}
