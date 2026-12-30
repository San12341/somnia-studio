// EXP-95 api-contract §2.2 接收端 trace ID 通道（G-1~G-3）。
//
// 读取 gRPC incoming metadata 的 x-request-id（全小写 key；metadata 属 grpc 官方
// 包，go.mod 既有依赖，零新增）。清洗规则与 TS/muse2api 跨端统一（§1.3）：
// trim → [A-Za-z0-9._-] 白名单剔除 → 128 截断 → 空返回 ""（日志占位 "-"）。
package server

import (
	"context"
	"encoding/json"
	"log"
	"regexp"
	"strings"
	"time"

	"google.golang.org/grpc/metadata"
)

const traceRequestIDKey = "x-request-id"
const traceRequestIDMaxLen = 128
const traceErrSummaryMaxLen = 160

var traceRequestIDForbidden = regexp.MustCompile(`[^A-Za-z0-9._-]`)
var traceURLRedact = regexp.MustCompile(`https?://\S+`)

// RequestIDFromContext 读取 x-request-id metadata（单值 string 语义，禁 binary/-bin）。
// 缺失 / 清洗后为空 → ""（调用方以 "-" 占位，G-3 始终打字段）。
func RequestIDFromContext(ctx context.Context) string {
	if ctx == nil {
		return ""
	}
	md, ok := metadata.FromIncomingContext(ctx)
	if !ok {
		return ""
	}
	for _, v := range md.Get(traceRequestIDKey) {
		if id := sanitizeTraceRequestID(v); id != "" {
			return id
		}
	}
	return ""
}

func sanitizeTraceRequestID(raw string) string {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return ""
	}
	sanitized := traceRequestIDForbidden.ReplaceAllString(trimmed, "")
	if len(sanitized) > traceRequestIDMaxLen {
		sanitized = sanitized[:traceRequestIDMaxLen]
	}
	return sanitized
}

// workerRPCTrace 承载 G-3 的每 RPC 两行结构化日志（字段定死，新增字段须升版本契约）：
//
//	{"ts":"…","svc":"media-worker","rpc":"ConcatVideos","requestId":"<rid|->","phase":"start"}
//	{"ts":"…","svc":"media-worker","rpc":"ConcatVideos","requestId":"<rid|->","phase":"done","durationMs":1234,"ok":true}
//
// err 时 ok=false 并附单行定长 err 摘要（URL 脱敏、去换行、截断——D2-5 日志体积
// 与脱敏口径；ffmpeg/下载类错误消息不含媒体 URL 与对象 key 内容）。
type workerRPCTrace struct {
	name      string
	requestID string
	startedAt time.Time
}

func beginWorkerRPC(ctx context.Context, name string) *workerRPCTrace {
	t := &workerRPCTrace{name: name, requestID: RequestIDFromContext(ctx), startedAt: time.Now()}
	logJSONLine(map[string]any{
		"ts":        t.startedAt.UTC().Format(time.RFC3339Nano),
		"svc":       "media-worker",
		"rpc":       t.name,
		"requestId": t.displayID(),
		"phase":     "start",
	})
	return t
}

func (t *workerRPCTrace) displayID() string {
	if t.requestID == "" {
		return "-"
	}
	return t.requestID
}

// finish 在 handler 返回路径上打 done 行；errSummary 传 "" 表示成功。
func (t *workerRPCTrace) finish(errSummary string) {
	done := map[string]any{
		"ts":        time.Now().UTC().Format(time.RFC3339Nano),
		"svc":       "media-worker",
		"rpc":       t.name,
		"requestId": t.displayID(),
		"phase":     "done",
		"durationMs": time.Since(t.startedAt).Milliseconds(),
		"ok":        errSummary == "",
	}
	if errSummary != "" {
		done["err"] = summarizeTraceErr(errSummary)
	}
	logJSONLine(done)
}

// logJSONLine 经标准 log 输出单行 JSON（start.sh 既有 stdout → 日志映射，零运维改动）。
func logJSONLine(fields map[string]any) {
	line, err := json.Marshal(fields)
	if err != nil {
		log.Printf(`{"svc":"media-worker","phase":"log_marshal_error"}`)
		return
	}
	log.Printf("%s", string(line))
}

// workerRPCErrSummary：handler defer 路径的错误摘要入参（nil → 成功）。
func workerRPCErrSummary(err error) string {
	if err == nil {
		return ""
	}
	return err.Error()
}

// summarizeTraceErr：URL 脱敏 → 单行化 → 定长截断。
func summarizeTraceErr(msg string) string {
	redacted := traceURLRedact.ReplaceAllString(msg, "<url>")
	redacted = strings.Join(strings.Fields(redacted), " ")
	if len(redacted) > traceErrSummaryMaxLen {
		redacted = redacted[:traceErrSummaryMaxLen]
	}
	return redacted
}
