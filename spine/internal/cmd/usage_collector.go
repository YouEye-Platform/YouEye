package cmd

import (
	"context"

	"github.com/youeye-platform/YouEye/spine/internal/logging"
	"github.com/youeye-platform/YouEye/spine/internal/storage"
	"github.com/youeye-platform/YouEye/spine/internal/usage"
)

// newUsageCollector is the box's own: it measures every container for GET /api/appliance/usage (package usage).
func newUsageCollector() *usage.Collector {
	source := usage.StorageSource{
		Pools: usage.LivePools,
		ZFS:   usage.LiveZFS,
		Databases: func(ctx context.Context) (map[string]uint64, error) {
			return usage.DatabaseSizes(ctx, func(ctx context.Context, sql string) (string, error) {
				return supportPSQLQuery(ctx, "postgres", sql)
			})
		},
		MainPool:  storage.PoolName,
		DataMount: storage.DataMountpoint,
	}
	return usage.NewCollector(usage.LiveKernel(usage.LiveInstances), source, usage.Dir, func(format string, args ...any) {
		logging.Linef("usage", "", format, args...)
	})
}
