// 会费账务系统独立副本节点（仅用 Go 标准库，可编译为单个静态二进制）。
//
// 两种连接方式同时支持：
//  1. 主节点/兄弟副本把快照推送到本节点的 POST /api/replica/snapshots（需要本节点有可达地址）；
//  2. 本节点主动轮询并拉取 PRIMARY_URL / REPLICA_URLS 的快照（不需要本节点有公网地址）。
//
// 所有 /api/replica/* 接口使用 Authorization: Bearer <REPLICA_TOKEN> 鉴权。
package main

import (
	"archive/zip"
	"bytes"
	"compress/gzip"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"time"
)

const maxSnapshotBytes = 512 << 20

type Config struct {
	Name         string
	Listen       string
	DataDir      string
	Token        string
	PrimaryURL   string
	PeerURLs     []string
	SyncInterval time.Duration
	Timeout      time.Duration
}

type ReceiptHash struct {
	File   string `json:"file"`
	SHA256 string `json:"sha256"`
	Size   int64  `json:"size"`
}

type Manifest struct {
	Version     int           `json:"version"`
	GeneratedAt string        `json:"generatedAt"`
	Entries     int           `json:"entries"`
	Attachments int           `json:"attachments"`
	AuditCount  int           `json:"auditCount"`
	AuditHead   string        `json:"auditHead"`
	AuditHashes []string      `json:"auditHashes"`
	Receipts    []ReceiptHash `json:"receipts"`
	Digest      string        `json:"digest"`
}

type IndexItem struct {
	ID          string `json:"id"`
	ReceivedAt  string `json:"receivedAt"`
	Size        int    `json:"size"`
	Digest      string `json:"digest"`
	AuditCount  int    `json:"auditCount"`
	AuditHead   string `json:"auditHead"`
	Entries     int    `json:"entries"`
	Attachments int    `json:"attachments"`
}

type StoreResult struct {
	Unchanged bool      `json:"unchanged"`
	Snapshot  IndexItem `json:"snapshot"`
	Manifest  Manifest  `json:"manifest"`
}

// 解析并校验后的快照内容，用于写入内容寻址存储。
type ParsedSnapshot struct {
	Manifest     Manifest
	ManifestRaw  []byte
	LedgerSQLite []byte
	Receipts     map[string][]byte // 文件名 -> 内容
}

type Store struct {
	mu    sync.Mutex
	dir   string
	index []IndexItem
}

var (
	hex64    = regexp.MustCompile(`^[0-9a-f]{64}$`)
	safeName = regexp.MustCompile(`^[A-Za-z0-9._-]+$`)
)

func envOr(key, def string) string {
	if v := strings.TrimSpace(os.Getenv(key)); v != "" {
		return v
	}
	return def
}

func envInt(key string, def int) int {
	var n int
	if _, err := fmt.Sscanf(strings.TrimSpace(os.Getenv(key)), "%d", &n); err != nil || n <= 0 {
		return def
	}
	return n
}

func loadDotEnv() {
	paths := []string{}
	if p := strings.TrimSpace(os.Getenv("REPLICA_ENV_FILE")); p != "" {
		paths = append(paths, p)
	}
	if exe, err := os.Executable(); err == nil {
		paths = append(paths, filepath.Join(filepath.Dir(exe), ".env"))
	}
	paths = append(paths, ".env")
	for _, p := range paths {
		data, err := os.ReadFile(p)
		if err != nil {
			continue
		}
		for _, line := range strings.Split(string(data), "\n") {
			line = strings.TrimSpace(line)
			if line == "" || strings.HasPrefix(line, "#") {
				continue
			}
			eq := strings.IndexByte(line, '=')
			if eq <= 0 {
				continue
			}
			k := strings.TrimSpace(line[:eq])
			v := strings.TrimSpace(line[eq+1:])
			if len(v) >= 2 && ((v[0] == '"' && v[len(v)-1] == '"') || (v[0] == '\'' && v[len(v)-1] == '\'')) {
				v = v[1 : len(v)-1]
			}
			if _, exists := os.LookupEnv(k); !exists {
				_ = os.Setenv(k, v)
			}
		}
		break
	}
}

func loadConfig() Config {
	intervalMs := envInt("REPLICA_SYNC_INTERVAL_MS", 60000)
	if intervalMs < 1000 {
		intervalMs = 1000
	}
	timeoutMs := envInt("REPLICA_HTTP_TIMEOUT_MS", 30000)
	if timeoutMs < 1000 {
		timeoutMs = 1000
	}
	var peers []string
	for _, p := range strings.Split(os.Getenv("REPLICA_URLS"), ",") {
		p = strings.TrimSpace(strings.TrimRight(strings.TrimSpace(p), "/"))
		if p != "" {
			peers = append(peers, p)
		}
	}
	name := strings.TrimSpace(os.Getenv("REPLICA_NAME"))
	if name == "" {
		if h, err := os.Hostname(); err == nil {
			name = strings.TrimSpace(h)
		}
	}
	if name == "" {
		name = "replica"
	}
	return Config{
		Name:         name,
		Listen:       envOr("REPLICA_LISTEN", ":4000"),
		DataDir:      envOr("REPLICA_DATA_DIR", "./data/replica"),
		Token:        strings.TrimSpace(os.Getenv("REPLICA_TOKEN")),
		PrimaryURL:   strings.TrimRight(strings.TrimSpace(os.Getenv("PRIMARY_URL")), "/"),
		PeerURLs:     peers,
		SyncInterval: time.Duration(intervalMs) * time.Millisecond,
		Timeout:      time.Duration(timeoutMs) * time.Millisecond,
	}
}

func randomHex(n int) string {
	b := make([]byte, n)
	if _, err := rand.Read(b); err != nil {
		return fmt.Sprintf("%x", time.Now().UnixNano())
	}
	return hex.EncodeToString(b)
}

func sha256Hex(b []byte) string {
	s := sha256.Sum256(b)
	return hex.EncodeToString(s[:])
}

func NewStore(dir string) (*Store, error) {
	for _, sub := range []string{dir, filepath.Join(dir, "blobs"), filepath.Join(dir, "snapshots")} {
		if err := os.MkdirAll(sub, 0o755); err != nil {
			return nil, err
		}
	}
	s := &Store{dir: dir}
	data, err := os.ReadFile(filepath.Join(dir, "index.jsonl"))
	if err != nil && !os.IsNotExist(err) {
		return nil, err
	}
	for _, line := range strings.Split(string(data), "\n") {
		line = strings.TrimSpace(line)
		if line == "" {
			continue
		}
		var item IndexItem
		if json.Unmarshal([]byte(line), &item) == nil && item.ID != "" && safeName.MatchString(item.ID) {
			s.index = append(s.index, item)
		}
	}
	return s, nil
}

func (s *Store) List() []IndexItem {
	s.mu.Lock()
	defer s.mu.Unlock()
	out := make([]IndexItem, len(s.index))
	copy(out, s.index)
	return out
}

func (s *Store) Latest() (IndexItem, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if len(s.index) == 0 {
		return IndexItem{}, false
	}
	return s.index[len(s.index)-1], true
}

func readZipFile(f *zip.File) ([]byte, error) {
	rc, err := f.Open()
	if err != nil {
		return nil, err
	}
	defer rc.Close()
	return io.ReadAll(io.LimitReader(rc, maxSnapshotBytes+1))
}

func parseAndValidateSnapshot(buf []byte, latest *IndexItem) (ParsedSnapshot, error) {
	zr, err := zip.NewReader(bytes.NewReader(buf), int64(len(buf)))
	if err != nil {
		return ParsedSnapshot{}, fmt.Errorf("invalid zip: %w", err)
	}
	fileMap := make(map[string]*zip.File, len(zr.File))
	for _, f := range zr.File {
		fileMap[f.Name] = f
	}
	mf, ok := fileMap["manifest.json"]
	if !ok {
		return ParsedSnapshot{}, errors.New("snapshot missing manifest.json")
	}
	mfBytes, err := readZipFile(mf)
	if err != nil {
		return ParsedSnapshot{}, fmt.Errorf("read manifest: %w", err)
	}
	var m Manifest
	if err := json.Unmarshal(mfBytes, &m); err != nil {
		return ParsedSnapshot{}, fmt.Errorf("invalid manifest: %w", err)
	}
	if !hex64.MatchString(m.Digest) {
		return ParsedSnapshot{}, errors.New("invalid manifest digest")
	}
	if m.AuditCount < 0 {
		return ParsedSnapshot{}, errors.New("invalid audit count")
	}
	if m.AuditCount > 0 {
		if len(m.AuditHashes) != m.AuditCount {
			return ParsedSnapshot{}, errors.New("manifest auditHashes length mismatch")
		}
		for _, h := range m.AuditHashes {
			if !hex64.MatchString(h) {
				return ParsedSnapshot{}, errors.New("invalid audit hash in manifest")
			}
		}
		if !hex64.MatchString(m.AuditHead) || m.AuditHashes[len(m.AuditHashes)-1] != m.AuditHead {
			return ParsedSnapshot{}, errors.New("manifest audit head mismatch")
		}
	} else if m.AuditHead != "" {
		return ParsedSnapshot{}, errors.New("manifest audit head mismatch")
	}
	dbFile, ok := fileMap["ledger.sqlite"]
	if !ok {
		return ParsedSnapshot{}, errors.New("snapshot missing ledger.sqlite")
	}
	ledger, err := readZipFile(dbFile)
	if err != nil {
		return ParsedSnapshot{}, fmt.Errorf("read ledger.sqlite: %w", err)
	}
	if len(ledger) == 0 {
		return ParsedSnapshot{}, errors.New("snapshot ledger.sqlite is empty")
	}
	declared := make(map[string]bool, len(m.Receipts))
	receipts := make(map[string][]byte, len(m.Receipts))
	for _, r := range m.Receipts {
		if !safeName.MatchString(r.File) || r.File == "." || r.File == ".." || !hex64.MatchString(r.SHA256) {
			return ParsedSnapshot{}, fmt.Errorf("invalid receipt manifest entry: %q", r.File)
		}
		if declared[r.File] {
			return ParsedSnapshot{}, fmt.Errorf("duplicate receipt manifest entry: %q", r.File)
		}
		declared[r.File] = true
		zf, ok := fileMap["receipts/"+r.File]
		if !ok {
			return ParsedSnapshot{}, fmt.Errorf("snapshot missing receipt file: %s", r.File)
		}
		data, err := readZipFile(zf)
		if err != nil {
			return ParsedSnapshot{}, fmt.Errorf("read receipt %s: %w", r.File, err)
		}
		if sha256Hex(data) != r.SHA256 || int64(len(data)) != r.Size {
			return ParsedSnapshot{}, fmt.Errorf("receipt hash mismatch: %s", r.File)
		}
		receipts[r.File] = data
	}
	for name := range fileMap {
		if strings.HasPrefix(name, "receipts/") {
			base := strings.TrimPrefix(name, "receipts/")
			if !declared[base] {
				return ParsedSnapshot{}, fmt.Errorf("receipt not declared in manifest: %s", base)
			}
		}
	}
	if latest != nil {
		if m.AuditCount < latest.AuditCount {
			return ParsedSnapshot{}, fmt.Errorf("snapshot older than stored (%d < %d)", m.AuditCount, latest.AuditCount)
		}
		if m.AuditCount == latest.AuditCount {
			if m.AuditHead != latest.AuditHead || m.Digest != latest.Digest {
				return ParsedSnapshot{}, errors.New("snapshot diverges from stored snapshot at same audit count")
			}
		} else if latest.AuditCount > 0 {
			if len(m.AuditHashes) < latest.AuditCount || m.AuditHashes[latest.AuditCount-1] != latest.AuditHead {
				return ParsedSnapshot{}, errors.New("snapshot does not extend stored audit chain")
			}
		}
	}
	return ParsedSnapshot{Manifest: m, ManifestRaw: mfBytes, LedgerSQLite: ledger, Receipts: receipts}, nil
}

func (s *Store) StoreSnapshot(buf []byte) (StoreResult, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	var latest *IndexItem
	if n := len(s.index); n > 0 {
		l := s.index[n-1]
		latest = &l
	}
	parsed, err := parseAndValidateSnapshot(buf, latest)
	if err != nil {
		return StoreResult{}, err
	}
	m := parsed.Manifest
	if latest != nil && latest.Digest == m.Digest && latest.AuditCount == m.AuditCount && latest.AuditHead == m.AuditHead {
		return StoreResult{Unchanged: true, Snapshot: *latest, Manifest: m}, nil
	}
	// 凭据按内容寻址存入 blobs/<sha256>，相同内容在多个快照/多个文件名之间只保存一份。
	blobDir := filepath.Join(s.dir, "blobs")
	for _, r := range m.Receipts {
		blobPath := filepath.Join(blobDir, r.SHA256)
		if st, statErr := os.Stat(blobPath); statErr == nil && st.Size() == r.Size {
			continue
		}
		tmp := blobPath + ".tmp-" + randomHex(4)
		if err := os.WriteFile(tmp, parsed.Receipts[r.File], 0o644); err != nil {
			return StoreResult{}, fmt.Errorf("write blob: %w", err)
		}
		if err := os.Rename(tmp, blobPath); err != nil {
			_ = os.Remove(tmp)
			return StoreResult{}, fmt.Errorf("store blob: %w", err)
		}
	}
	// 每个快照只保存 manifest.json 和 gzip 压缩的 ledger.sqlite，下载时按清单从 blobs 重新组装完整 zip。
	id := fmt.Sprintf("%d_%s_%s", time.Now().UnixMilli(), randomHex(3), m.Digest[:12])
	snapDir := filepath.Join(s.dir, "snapshots", id)
	if err := os.MkdirAll(snapDir, 0o755); err != nil {
		return StoreResult{}, fmt.Errorf("create snapshot dir: %w", err)
	}
	if err := os.WriteFile(filepath.Join(snapDir, "manifest.json"), parsed.ManifestRaw, 0o644); err != nil {
		_ = os.RemoveAll(snapDir)
		return StoreResult{}, fmt.Errorf("write snapshot manifest: %w", err)
	}
	var gzBuf bytes.Buffer
	gw := gzip.NewWriter(&gzBuf)
	if _, err := gw.Write(parsed.LedgerSQLite); err != nil {
		_ = gw.Close()
		_ = os.RemoveAll(snapDir)
		return StoreResult{}, fmt.Errorf("compress snapshot database: %w", err)
	}
	if err := gw.Close(); err != nil {
		_ = os.RemoveAll(snapDir)
		return StoreResult{}, fmt.Errorf("compress snapshot database: %w", err)
	}
	if err := os.WriteFile(filepath.Join(snapDir, "ledger.sqlite.gz"), gzBuf.Bytes(), 0o644); err != nil {
		_ = os.RemoveAll(snapDir)
		return StoreResult{}, fmt.Errorf("write snapshot database: %w", err)
	}
	item := IndexItem{
		ID: id, ReceivedAt: time.Now().UTC().Format(time.RFC3339Nano), Size: len(buf),
		Digest: m.Digest, AuditCount: m.AuditCount, AuditHead: m.AuditHead,
		Entries: m.Entries, Attachments: m.Attachments,
	}
	line, err := json.Marshal(item)
	if err == nil {
		f, ferr := os.OpenFile(filepath.Join(s.dir, "index.jsonl"), os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o644)
		if ferr == nil {
			_, werr := f.Write(append(line, '\n'))
			cerr := f.Close()
			if werr != nil || cerr != nil {
				err = errors.New("write index failed")
			}
		} else {
			err = ferr
		}
	}
	if err != nil {
		_ = os.RemoveAll(snapDir)
		return StoreResult{}, err
	}
	s.index = append(s.index, item)
	return StoreResult{Unchanged: false, Snapshot: item, Manifest: m}, nil
}

// 将存储在 blobs/ 与 snapshots/ 中的快照重新组装为与主节点兼容的 stored（未压缩）zip。
func (s *Store) writeSnapshotZip(w io.Writer, manifestRaw, ledger []byte, receipts []ReceiptHash) error {
	zw := zip.NewWriter(w)
	write := func(name string, data []byte) error {
		fh := &zip.FileHeader{Name: name, Method: zip.Store}
		fw, err := zw.CreateHeader(fh)
		if err != nil {
			return err
		}
		_, err = fw.Write(data)
		return err
	}
	if err := write("manifest.json", manifestRaw); err != nil {
		_ = zw.Close()
		return err
	}
	if err := write("ledger.sqlite", ledger); err != nil {
		_ = zw.Close()
		return err
	}
	for _, r := range receipts {
		data, err := os.ReadFile(filepath.Join(s.dir, "blobs", r.SHA256))
		if err != nil {
			_ = zw.Close()
			return fmt.Errorf("read blob %s: %w", r.SHA256, err)
		}
		if sha256Hex(data) != r.SHA256 {
			_ = zw.Close()
			return fmt.Errorf("blob corrupted: %s", r.SHA256)
		}
		if err := write("receipts/"+r.File, data); err != nil {
			_ = zw.Close()
			return err
		}
	}
	return zw.Close()
}

func (s *Store) snapshotZipLocked(item IndexItem) ([]byte, error) {
	snapDir := filepath.Join(s.dir, "snapshots", item.ID)
	manifestRaw, err := os.ReadFile(filepath.Join(snapDir, "manifest.json"))
	if err == nil {
		gzData, err := os.ReadFile(filepath.Join(snapDir, "ledger.sqlite.gz"))
		if err != nil {
			return nil, fmt.Errorf("read snapshot database: %w", err)
		}
		gr, err := gzip.NewReader(bytes.NewReader(gzData))
		if err != nil {
			return nil, fmt.Errorf("open snapshot database: %w", err)
		}
		ledger, rerr := io.ReadAll(gr)
		cerr := gr.Close()
		if rerr != nil {
			return nil, fmt.Errorf("decompress snapshot database: %w", rerr)
		}
		if cerr != nil {
			return nil, cerr
		}
		var m Manifest
		if err := json.Unmarshal(manifestRaw, &m); err != nil {
			return nil, fmt.Errorf("parse snapshot manifest: %w", err)
		}
		var buf bytes.Buffer
		if err := s.writeSnapshotZip(&buf, manifestRaw, ledger, m.Receipts); err != nil {
			return nil, err
		}
		return buf.Bytes(), nil
	}
	// 兼容旧格式：数据目录下直接保存的完整 zip 文件。
	if data, lerr := os.ReadFile(filepath.Join(s.dir, item.ID)); lerr == nil {
		return data, nil
	}
	return nil, fmt.Errorf("read stored snapshot: %w", err)
}

func (s *Store) LatestZip() ([]byte, IndexItem, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if len(s.index) == 0 {
		return nil, IndexItem{}, errors.New("no snapshot stored")
	}
	item := s.index[len(s.index)-1]
	data, err := s.snapshotZipLocked(item)
	if err != nil {
		return nil, IndexItem{}, err
	}
	return data, item, nil
}

func (s *Store) SnapshotByID(id string) ([]byte, IndexItem, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, item := range s.index {
		if item.ID == id {
			data, err := s.snapshotZipLocked(item)
			if err != nil {
				return nil, IndexItem{}, err
			}
			return data, item, nil
		}
	}
	return nil, IndexItem{}, errors.New("snapshot not found")
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}

func writeErr(w http.ResponseWriter, status int, msg string) {
	writeJSON(w, status, map[string]string{"error": msg})
}

func authOK(r *http.Request, token string) bool {
	parts := strings.Fields(r.Header.Get("Authorization"))
	if len(parts) != 2 || !strings.EqualFold(parts[0], "Bearer") {
		return false
	}
	return subtle.ConstantTimeCompare([]byte(parts[1]), []byte(token)) == 1
}

func (s *Store) Handler(cfg Config) http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("/healthz", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet && r.Method != http.MethodHead {
			writeErr(w, http.StatusMethodNotAllowed, "method not allowed")
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"ok": true, "role": "replica"})
	})
	auth := func(h http.HandlerFunc) http.HandlerFunc {
		return func(w http.ResponseWriter, r *http.Request) {
			if !authOK(r, cfg.Token) {
				w.Header().Set("WWW-Authenticate", "Bearer")
				writeErr(w, http.StatusUnauthorized, "Valid replica token required")
				return
			}
			h(w, r)
		}
	}
	mux.HandleFunc("/api/replica/snapshots", auth(s.handleSnapshots))
	mux.HandleFunc("/api/replica/snapshots/", auth(s.handleSnapshotByID))
	mux.HandleFunc("/api/replica/manifest", auth(s.handleManifest))
	mux.HandleFunc("/api/replica/latest", auth(s.handleLatest))
	return mux
}

func (s *Store) handleSnapshots(w http.ResponseWriter, r *http.Request) {
	switch r.Method {
	case http.MethodGet:
		items := s.List()
		if items == nil {
			items = []IndexItem{}
		}
		writeJSON(w, http.StatusOK, map[string]any{"snapshots": items})
	case http.MethodPost:
		r.Body = http.MaxBytesReader(w, r.Body, maxSnapshotBytes)
		buf, err := io.ReadAll(r.Body)
		if err != nil {
			var maxErr *http.MaxBytesError
			if errors.As(err, &maxErr) {
				writeErr(w, http.StatusRequestEntityTooLarge, "snapshot too large")
				return
			}
			writeErr(w, http.StatusBadRequest, "read body failed")
			return
		}
		res, err := s.StoreSnapshot(buf)
		if err != nil {
			log.Printf("[replica] rejected snapshot: %v", err)
			writeErr(w, http.StatusBadRequest, err.Error())
			return
		}
		if !res.Unchanged {
			log.Printf("[replica] stored pushed snapshot %s (audit=%d digest=%.12s)", res.Snapshot.ID, res.Snapshot.AuditCount, res.Snapshot.Digest)
		}
		writeJSON(w, http.StatusOK, res)
	default:
		writeErr(w, http.StatusMethodNotAllowed, "method not allowed")
	}
}

func (s *Store) handleSnapshotByID(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		writeErr(w, http.StatusMethodNotAllowed, "method not allowed")
		return
	}
	id := strings.TrimPrefix(r.URL.Path, "/api/replica/snapshots/")
	if !safeName.MatchString(id) || id == "." || id == ".." {
		writeErr(w, http.StatusNotFound, "Snapshot not found")
		return
	}
	data, item, err := s.SnapshotByID(id)
	if err != nil {
		writeErr(w, http.StatusNotFound, "Snapshot not found")
		return
	}
	w.Header().Set("Content-Type", "application/zip")
	w.Header().Set("Content-Length", fmt.Sprintf("%d", len(data)))
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("X-Ledger-Digest", item.Digest)
	w.WriteHeader(http.StatusOK)
	if r.Method != http.MethodHead {
		_, _ = w.Write(data)
	}
}

func (s *Store) handleManifest(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		writeErr(w, http.StatusMethodNotAllowed, "method not allowed")
		return
	}
	item, ok := s.Latest()
	if !ok {
		writeErr(w, http.StatusNotFound, "No snapshot yet")
		return
	}
	writeJSON(w, http.StatusOK, Manifest{
		Version: 1, GeneratedAt: item.ReceivedAt,
		Entries: item.Entries, Attachments: item.Attachments,
		AuditCount: item.AuditCount, AuditHead: item.AuditHead, Digest: item.Digest,
	})
}

func (s *Store) handleLatest(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		writeErr(w, http.StatusMethodNotAllowed, "method not allowed")
		return
	}
	data, item, err := s.LatestZip()
	if err != nil {
		writeErr(w, http.StatusNotFound, "No snapshot yet")
		return
	}
	w.Header().Set("Content-Type", "application/zip")
	w.Header().Set("Content-Length", fmt.Sprintf("%d", len(data)))
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("X-Ledger-Digest", item.Digest)
	w.WriteHeader(http.StatusOK)
	if r.Method != http.MethodHead {
		_, _ = w.Write(data)
	}
}

func httpGet(client *http.Client, url, token string) (*http.Response, error) {
	req, err := http.NewRequest(http.MethodGet, url, nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("Authorization", "Bearer "+token)
	return client.Do(req)
}

func pullFromSource(src string, cfg Config, store *Store, client *http.Client) error {
	resp, err := httpGet(client, src+"/api/replica/manifest", cfg.Token)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode == http.StatusNotFound {
		_, _ = io.Copy(io.Discard, resp.Body)
		return nil
	}
	if resp.StatusCode != http.StatusOK {
		msg, _ := io.ReadAll(io.LimitReader(resp.Body, 256))
		return fmt.Errorf("manifest HTTP %d %s", resp.StatusCode, strings.TrimSpace(string(msg)))
	}
	var remote Manifest
	if err := json.NewDecoder(io.LimitReader(resp.Body, 1<<20)).Decode(&remote); err != nil {
		return fmt.Errorf("decode manifest: %w", err)
	}
	if remote.Digest == "" {
		return errors.New("remote manifest has empty digest")
	}
	if latest, ok := store.Latest(); ok {
		if remote.Digest == latest.Digest {
			return nil
		}
		if remote.AuditCount < latest.AuditCount {
			return fmt.Errorf("remote snapshot older than local (%d < %d)", remote.AuditCount, latest.AuditCount)
		}
		if remote.AuditCount == latest.AuditCount && (remote.AuditHead != latest.AuditHead || remote.Digest != latest.Digest) {
			return fmt.Errorf("remote snapshot diverges at audit count %d", remote.AuditCount)
		}
	}
	resp2, err := httpGet(client, src+"/api/replica/latest", cfg.Token)
	if err != nil {
		return err
	}
	defer resp2.Body.Close()
	if resp2.StatusCode != http.StatusOK {
		msg, _ := io.ReadAll(io.LimitReader(resp2.Body, 256))
		return fmt.Errorf("latest HTTP %d %s", resp2.StatusCode, strings.TrimSpace(string(msg)))
	}
	buf, err := io.ReadAll(io.LimitReader(resp2.Body, maxSnapshotBytes+1))
	if err != nil {
		return fmt.Errorf("download snapshot: %w", err)
	}
	if len(buf) > maxSnapshotBytes {
		return errors.New("snapshot exceeds size limit")
	}
	res, err := store.StoreSnapshot(buf)
	if err != nil {
		return fmt.Errorf("validate/store: %w", err)
	}
	if res.Unchanged {
		log.Printf("[sync] %s already up to date", src)
	} else {
		log.Printf("[sync] stored snapshot %s from %s (audit=%d digest=%.12s)", res.Snapshot.ID, src, res.Snapshot.AuditCount, res.Snapshot.Digest)
	}
	return nil
}

// 主动向主节点回报本副本当前保存快照的摘要，供主节点对比是否被篡改。
func sendCheckin(cfg Config, store *Store, client *http.Client) {
	if cfg.PrimaryURL == "" {
		return
	}
	item, ok := store.Latest()
	if !ok {
		return
	}
	body, err := json.Marshal(map[string]any{
		"source": cfg.Name, "digest": item.Digest, "auditCount": item.AuditCount,
		"auditHead": item.AuditHead, "at": time.Now().UTC().Format(time.RFC3339Nano),
	})
	if err != nil {
		return
	}
	req, err := http.NewRequest(http.MethodPost, cfg.PrimaryURL+"/api/replica/checkin", bytes.NewReader(body))
	if err != nil {
		log.Printf("[checkin] %v", err)
		return
	}
	req.Header.Set("Authorization", "Bearer "+cfg.Token)
	req.Header.Set("Content-Type", "application/json")
	resp, err := client.Do(req)
	if err != nil {
		log.Printf("[checkin] primary %s: %v", cfg.PrimaryURL, err)
		return
	}
	defer resp.Body.Close()
	respBody, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if resp.StatusCode != http.StatusOK {
		log.Printf("[checkin] primary HTTP %d %s", resp.StatusCode, strings.TrimSpace(string(respBody)))
		return
	}
	var result struct {
		Status string `json:"status"`
		Match  bool   `json:"match"`
	}
	if json.Unmarshal(respBody, &result) == nil && result.Status != "" && result.Status != "match" {
		if result.Status == "mismatch" {
			log.Printf("[checkin] WARNING: 主节点回报摘要不一致（status=mismatch, digest=%.12s）", item.Digest)
		} else {
			log.Printf("[checkin] 主节点回报 status=%s", result.Status)
		}
	}
}

func syncOnce(cfg Config, store *Store) {
	sources := make([]string, 0, 1+len(cfg.PeerURLs))
	seen := map[string]bool{}
	add := func(u string) {
		u = strings.TrimRight(strings.TrimSpace(u), "/")
		if u != "" && !seen[u] {
			seen[u] = true
			sources = append(sources, u)
		}
	}
	add(cfg.PrimaryURL)
	for _, p := range cfg.PeerURLs {
		add(p)
	}
	if len(sources) == 0 {
		return
	}
	client := &http.Client{Timeout: cfg.Timeout}
	for _, src := range sources {
		if err := pullFromSource(src, cfg, store, client); err != nil {
			log.Printf("[sync] source %s: %v", src, err)
		}
	}
	sendCheckin(cfg, store, client)
}

func main() {
	log.SetFlags(log.LstdFlags | log.LUTC)
	loadDotEnv()
	cfg := loadConfig()
	if cfg.Token == "" {
		log.Fatal("REPLICA_TOKEN 不能为空")
	}
	store, err := NewStore(cfg.DataDir)
	if err != nil {
		log.Fatalf("init store: %v", err)
	}
	go func() {
		syncOnce(cfg, store)
		ticker := time.NewTicker(cfg.SyncInterval)
		defer ticker.Stop()
		for range ticker.C {
			syncOnce(cfg, store)
		}
	}()
	srv := &http.Server{
		Addr:              cfg.Listen,
		Handler:           store.Handler(cfg),
		ReadHeaderTimeout: 10 * time.Second,
	}
	log.Printf("[replica] listening on %s, data dir %s, primary=%q, peers=%d, interval=%s", cfg.Listen, cfg.DataDir, cfg.PrimaryURL, len(cfg.PeerURLs), cfg.SyncInterval)
	if err := srv.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
		log.Fatalf("listen: %v", err)
	}
}
