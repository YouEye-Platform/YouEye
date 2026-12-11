package systemupdate

import (
	"fmt"
	"sort"
	"strings"
)

// A core part (the Control Panel, the dashboard, YouEye ID) is a container made from an OCI image; what an installed
// part holds is the image it was made from (corepart.KeyImage). A check compares that digest with the one the
// release's file carries; the findings keep the shape the health and observation readers know: a part made from
// another image is one changed entry, a part whose image is not known is one unrecorded entry.

// CorePayloadMode says what a check of an installed tree may refuse. Which
// mode a caller uses is decided by who wrote the tree, never by convenience:
// a check that runs in the installed Spine must not refuse an update, a
// recovery or a boot because of the state of a tree this request did not write.
type CorePayloadMode int

const (
	// CorePayloadRecord is for a tree this request did not write: about to be
	// replaced, reused, restored or merely installed. Differences are counted
	// and reported, never refused. Only a tree that cannot be reached at all
	// (no container, no application directory, a cancelled context) is an error.
	CorePayloadRecord CorePayloadMode = iota
	// CorePayloadStrict is for a tree written in this request, a freshly
	// extracted stage and a fresh install: a recorded path that is missing or
	// changed is refused. Paths that were not shipped are counted, never refused.
	CorePayloadStrict
)

// CorePayloadFindings is what one complete walk of a tree found. Counts and
// reasons may be written to durable evidence; Paths never is.
type CorePayloadFindings struct {
	Unrecorded int `json:"unrecorded"`
	Changed    int `json:"changed"`
	Missing    int `json:"missing"`
	// UnrecordedCapped: the walk stopped descending into directories that were
	// not shipped, so Unrecorded is a lower bound.
	UnrecordedCapped bool `json:"unrecorded_capped,omitempty"`
	// Reasons counts the changed paths by kind (changed-bytes, changed-mode,
	// changed-link, invalid-type-or-link, changed-during-observation, unreadable).
	Reasons map[string]int `json:"reasons,omitempty"`
	// Paths is a bounded sample for an operator's terminal.
	Paths []CorePayloadFinding `json:"paths,omitempty"`
}

type CorePayloadFinding struct {
	Path   string `json:"path"`
	Reason string `json:"reason"`
}

const corePayloadSampleLimit = 20

// Differs: a recorded path is missing or changed. Paths that were not shipped
// do not make a tree differ.
func (f CorePayloadFindings) Differs() bool { return f.Changed+f.Missing > 0 }

func (f *CorePayloadFindings) note(name, reason string) {
	switch reason {
	case "unrecorded-path":
		f.Unrecorded++
	case "missing-path":
		f.Missing++
	default:
		f.Changed++
		if f.Reasons == nil {
			f.Reasons = map[string]int{}
		}
		f.Reasons[reason]++
	}
	if len(f.Paths) < corePayloadSampleLimit {
		if len(name) > 256 {
			name = name[:256] + "…"
		}
		f.Paths = append(f.Paths, CorePayloadFinding{Path: name, Reason: reason})
	}
}

// Merge adds another part's findings.
func (f CorePayloadFindings) Merge(other CorePayloadFindings) CorePayloadFindings {
	f.Unrecorded += other.Unrecorded
	f.Changed += other.Changed
	f.Missing += other.Missing
	for reason, count := range other.Reasons {
		if f.Reasons == nil {
			f.Reasons = map[string]int{}
		}
		f.Reasons[reason] += count
	}
	for _, path := range other.Paths {
		if len(f.Paths) < corePayloadSampleLimit {
			f.Paths = append(f.Paths, path)
		}
	}
	return f
}

// Counts is the durable form: numbers and reasons, never a path.
func (f CorePayloadFindings) Counts() string {
	bound := ""
	if f.UnrecordedCapped {
		bound = "at least "
	}
	out := fmt.Sprintf("%s%d unrecorded, %d changed, %d missing", bound, f.Unrecorded, f.Changed, f.Missing)
	if len(f.Reasons) == 0 {
		return out
	}
	reasons := make([]string, 0, len(f.Reasons))
	for reason, count := range f.Reasons {
		reasons = append(reasons, fmt.Sprintf("%s %d", reason, count))
	}
	sort.Strings(reasons)
	return out + " (" + strings.Join(reasons, ", ") + ")"
}

// Summary is one of the three states a reader sees: "verified",
// "verified, 3 extra files" or "modified (1 changed, 0 missing)".
func (f CorePayloadFindings) Summary() string {
	extra := ""
	if f.Unrecorded > 0 {
		bound, plural := "", "s"
		if f.UnrecordedCapped {
			bound = "at least "
		}
		if f.Unrecorded == 1 {
			plural = ""
		}
		extra = fmt.Sprintf(", %s%d extra file%s", bound, f.Unrecorded, plural)
	}
	if f.Differs() {
		return fmt.Sprintf("modified (%d changed, %d missing)%s", f.Changed, f.Missing, extra)
	}
	return "verified" + extra
}

// CorePayloadDifferenceError is the strict refusal. Its text carries counts and
// reasons only, so it may reach durable evidence.
type CorePayloadDifferenceError struct{ Findings CorePayloadFindings }

func (e *CorePayloadDifferenceError) Error() string {
	return "installed payload differs from its recorded files: " + e.Findings.Counts()
}
