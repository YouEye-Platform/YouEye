package systemupdate

import (
	"context"
	"sort"
	"strconv"
)

// coreStartOrder is the order a System update starts the containers it held: the order Incus's own autostart uses at
// boot, so a database runs before the apps that use it. The Control Panel, YouEye ID and the dashboard come first,
// then the containers with neither boot.autostart.priority nor boot.autostart.delay (an app's database and cache),
// then the others one by one, highest priority first (the shared PostgreSQL, the platform, app sidecars, workers,
// main containers; the Control Panel writes the priorities by role), ties by name. config reads a container's
// current configuration; one it cannot read counts as having no priority. The containers themselves are not changed.
func coreStartOrder(containers []CoreCheckpointContainer, config func(CoreCheckpointContainer) map[string]string) []CoreCheckpointContainer {
	type entry struct {
		c        CoreCheckpointContainer
		group    int
		priority int
	}
	entries := make([]entry, 0, len(containers))
	for _, c := range containers {
		e := entry{c: c, group: 2}
		if isCorePart(c.Name) {
			e.group = 0
		} else if values := config(c); values["boot.autostart.priority"] == "" && values["boot.autostart.delay"] == "" {
			e.group = 1
		} else {
			// Incus reads a priority that is no number as 0, as here.
			e.priority, _ = strconv.Atoi(values["boot.autostart.priority"])
		}
		entries = append(entries, e)
	}
	sort.SliceStable(entries, func(i, j int) bool {
		a, b := entries[i], entries[j]
		if a.group != b.group {
			return a.group < b.group
		}
		if a.group == 0 {
			// The Control Panel, then YouEye ID, then the dashboard.
			return corePartRank(a.c.Name) < corePartRank(b.c.Name)
		}
		if a.priority != b.priority {
			return a.priority > b.priority
		}
		return a.c.Name < b.c.Name
	})
	out := make([]CoreCheckpointContainer, len(entries))
	for i, e := range entries {
		out[i] = e.c
	}
	return out
}

// coreStartOrderLive orders by each container's configuration as Incus has it now (completionContainer); a
// container that cannot be read keeps no priority here, and the start loop reports it as before.
func (p NativeCoreCheckpoint) coreStartOrderLive(ctx context.Context, containers []CoreCheckpointContainer) []CoreCheckpointContainer {
	return coreStartOrder(containers, func(c CoreCheckpointContainer) map[string]string {
		actual, err := p.completionContainer(ctx, c)
		if err != nil {
			return nil
		}
		return actual.Config
	})
}

// corePartRank is a core container's place in coreParts.
func corePartRank(name string) int {
	for i, n := range coreParts {
		if n == name {
			return i
		}
	}
	return len(coreParts)
}
