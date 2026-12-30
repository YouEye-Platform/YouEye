package usage

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"strings"
	"testing"
	"time"
)

var countTime = time.Date(2027, 3, 1, 12, 0, 0, 0, time.UTC)

func recordedSource(t *testing.T) StorageSource {
	t.Helper()
	recorded, err := os.ReadFile("testdata/zfs-list.txt")
	if err != nil {
		t.Fatal(err)
	}
	return StorageSource{
		Pools: func(context.Context) (map[string]string, error) {
			return map[string]string{"default": "default/incus"}, nil
		},
		ZFS: func(_ context.Context, pool string) (string, error) {
			if pool == "default" {
				return string(recorded), nil
			}
			return "", errors.New("no such pool")
		},
		Databases: func(context.Context) (map[string]uint64, error) {
			return map[string]uint64{"notes": 100 << 20, "youeye_ui": 20 << 20}, nil
		},
		MainPool: "default", DataMount: "/var/lib/youeye",
	}
}

func (s *Storage) sum(p Pool) uint64 {
	total := p.ReservedBytes + p.ImageBytes + p.OtherBytes
	in := func(pool string) bool {
		for _, name := range p.IncusPools {
			if name == pool {
				return true
			}
		}
		return false
	}
	for _, c := range s.Containers {
		if in(c.Pool) {
			total += c.Bytes + c.SnapshotBytes
		}
	}
	for _, v := range s.Volumes {
		if in(v.Pool) {
			total += v.Bytes + v.SnapshotBytes
		}
	}
	if p.Main {
		for _, d := range s.Databases {
			total += d.Bytes
		}
	}
	return total
}

func TestCountARecordedBox(t *testing.T) {
	count, err := recordedSource(t).Count(context.Background(), countTime)
	if err != nil {
		t.Fatal(err)
	}
	if len(count.Problems) != 0 || len(count.Pools) != 1 {
		t.Fatalf("%+v", count)
	}
	pool := count.Pools[0]
	if !pool.Main || pool.UsedBytes == 0 || pool.AvailableBytes == 0 || pool.ImageBytes < 900<<20 || pool.OtherBytes == 0 || pool.ReservedBytes == 0 {
		t.Errorf("%+v", pool)
	}
	if sum := count.sum(pool); sum != pool.UsedBytes {
		t.Errorf("the parts are %d, the pool uses %d", sum, pool.UsedBytes)
	}
	found := map[string]uint64{}
	for _, c := range count.Containers {
		found[c.Project+"/"+c.Name] = c.Bytes
		if c.Name == "app-notes" && c.SnapshotBytes == 0 {
			t.Error("a container's snapshot takes no room")
		}
	}
	if len(found) != 16 || found["usage-try/try-1"] == 0 || found["default/app-notes"] < 70<<20 {
		t.Errorf("%v", found)
	}
	volumes := map[string]StoredVolume{}
	for _, v := range count.Volumes {
		volumes[v.Name] = v
	}
	if len(volumes) != 5 || volumes["demo_vol"].Project != "default" || volumes["demo_vol"].Pool != "default" || volumes["ye-home-42567487-9ba8-4d25-9ead-1c21970f5f68"].SnapshotBytes != 57344 {
		t.Errorf("%+v", volumes)
	}
	for _, d := range count.Databases {
		if d.Bytes >= d.SizeBytes || d.Bytes == 0 {
			t.Errorf("a database doesn't take its part of the compressed room: %+v", d)
		}
	}
	if len(count.Databases) != 2 || count.Databases[0].Bytes/5 != count.Databases[1].Bytes {
		t.Errorf("not in proportion: %+v", count.Databases)
	}
}

const secondPool = "movies\t1000\t9000\t10\t0\t0\t10\tnone\n" +
	"movies/incus\t990\t9000\t10\t0\t0\t10\tlegacy\n" +
	"movies/incus/custom/default_app-film-data\t500\t9000\t400\t100\t0\t800\tlegacy\n" +
	"movies/incus/custom/default_app-film-data/nested\t30\t9000\t30\t0\t0\t30\tlegacy\n" +
	"movies/incus/deleted/images/abc\t20\t9000\t20\t0\t0\t20\tlegacy\n" +
	"movies/incus/containers/app-film\t200\t9000\t50\t0\t150\t50\tlegacy\n" +
	"movies/other\t200\t9000\t200\t0\t0\t200\t/movies\n"

func TestCountASecondPoolAndWhatIsMissing(t *testing.T) {
	source := recordedSource(t)
	main := source.ZFS
	source.Pools = func(context.Context) (map[string]string, error) {
		return map[string]string{"default": "default/incus", "films": "movies/incus", "unplugged": "stick/incus"}, nil
	}
	source.ZFS = func(ctx context.Context, pool string) (string, error) {
		if pool == "movies" {
			return secondPool, nil
		}
		return main(ctx, pool)
	}
	source.Databases = func(context.Context) (map[string]uint64, error) { return nil, errors.New("PostgreSQL is starting") }
	count, err := source.Count(context.Background(), countTime)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Join(count.Problems, ",") != "databases,pool stick" || len(count.Pools) != 2 {
		t.Fatalf("%+v", count)
	}
	films := count.Pools[1]
	if films.Name != "movies" || films.Main || films.IncusPools[0] != "films" || films.ImageBytes != 20 || films.OtherBytes != 220 || films.ReservedBytes != 1000-820-150+150-150 {
		t.Errorf("%+v", films)
	}
	for _, pool := range count.Pools {
		if sum := count.sum(pool); sum != pool.UsedBytes {
			t.Errorf("%s: the parts are %d, the pool uses %d", pool.Name, sum, pool.UsedBytes)
		}
	}
	for _, v := range count.Volumes {
		if v.Name == "app-film-data" && (v.Bytes != 430 || v.SnapshotBytes != 100 || v.Pool != "films") {
			t.Errorf("%+v", v)
		}
	}
	data, _ := json.Marshal(count)
	if !strings.Contains(string(data), `"databases":null`) {
		t.Error("databases that can't be read are not null")
	}
	source.ZFS = func(context.Context, string) (string, error) { return "", errors.New("no") }
	if _, err := source.Count(context.Background(), countTime); err == nil {
		t.Error("the main pool can't be read and there is a count")
	}
	source.ZFS = func(context.Context, string) (string, error) { return "default\tx\t1\t1\t1\t1\t1\t/\n", nil }
	if _, err := source.Count(context.Background(), countTime); err == nil {
		t.Error("nonsense made a count")
	}
}

func TestDatabaseSizes(t *testing.T) {
	ask := func(out string, err error) (map[string]uint64, error) {
		return DatabaseSizes(context.Background(), func(_ context.Context, sql string) (string, error) {
			if !strings.Contains(sql, "pg_database_size") {
				t.Error(sql)
			}
			return out, err
		})
	}
	sizes, err := ask("notes|123\nodd|name|7\n", nil)
	if err != nil || sizes["notes"] != 123 || sizes["odd|name"] != 7 {
		t.Errorf("%v %v", sizes, err)
	}
	// PostgreSQL's warning about the system's sorting order shares the output.
	sizes, err = ask("WARNING:  database \"youeye_ui\" has a collation version mismatch\nDETAIL:  The database was created using collation version 2.36, but the operating system provides version 2.41.\nHINT:  Rebuild all objects in this database | and run ALTER DATABASE.\nnotes|123\n", nil)
	if err != nil || len(sizes) != 1 || sizes["notes"] != 123 {
		t.Errorf("after a warning: %v %v", sizes, err)
	}
	for _, out := range []string{"", "notes", "notes|x", "WARNING:  odd\n"} {
		if _, err := ask(out, nil); err == nil {
			t.Errorf("%q was taken", out)
		}
	}
	if _, err := ask("", errors.New("down")); err == nil {
		t.Error("no error")
	}
}
