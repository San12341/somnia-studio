package server

import (
	"context"
	"strings"
	"testing"

	"google.golang.org/grpc/metadata"
)

// EXP-95 api-contract §2.2 G-1 / §1.3 清洗规则（trim → 白名单剔除 → 128 截断 → 空为 ""）。

func TestRequestIDFromContextReadsSanitizedSingleValue(t *testing.T) {
	md := metadata.Pairs("x-request-id", "  req-abc_123.v2\n")
	ctx := metadata.NewIncomingContext(context.Background(), md)
	if got := RequestIDFromContext(ctx); got != "req-abc_123.v2" {
		t.Fatalf("sanitized id mismatch: %q", got)
	}
}

func TestRequestIDFromContextStripsForbiddenChars(t *testing.T) {
	// 白名单外字符（含 ':'）逐个剔除——':' 形态 ID 在下游清洗变形（§1.3，design R9）。
	md := metadata.Pairs("x-request-id", "abc:def/ghi*j 2026")
	ctx := metadata.NewIncomingContext(context.Background(), md)
	if got := RequestIDFromContext(ctx); got != "abcdefghij2026" {
		t.Fatalf("forbidden-char strip mismatch: %q", got)
	}
}

func TestRequestIDFromContextTruncatesTo128(t *testing.T) {
	long := strings.Repeat("a", 200)
	md := metadata.Pairs("x-request-id", long)
	ctx := metadata.NewIncomingContext(context.Background(), md)
	got := RequestIDFromContext(ctx)
	if len(got) != 128 {
		t.Fatalf("expected 128-char truncation, got %d", len(got))
	}
}

func TestRequestIDFromContextEmptyAndMissing(t *testing.T) {
	if got := RequestIDFromContext(context.Background()); got != "" {
		t.Fatalf("missing metadata must yield empty, got %q", got)
	}
	blankCtx := metadata.NewIncomingContext(context.Background(), metadata.Pairs("x-request-id", "   "))
	if got := RequestIDFromContext(blankCtx); got != "" {
		t.Fatalf("blank value must yield empty, got %q", got)
	}
	// 全白名单外字符清洗后为空 → ""（日志占位 "-"）。
	forbiddenCtx := metadata.NewIncomingContext(context.Background(), metadata.Pairs("x-request-id", ":://"))
	if got := RequestIDFromContext(forbiddenCtx); got != "" {
		t.Fatalf("all-forbidden value must yield empty, got %q", got)
	}
}

func TestSanitizeTraceErrSingleLineAndRedacted(t *testing.T) {
	raw := "download url: https://example.com/a.mp4\nsecond line with https://other.com/b.mp4 trailing"
	got := summarizeTraceErr(raw)
	if strings.Contains(got, "https://") {
		t.Fatalf("URL must be redacted: %q", got)
	}
	if strings.Contains(got, "\n") {
		t.Fatalf("summary must be single line: %q", got)
	}
	long := strings.Repeat("x", 400)
	if got := summarizeTraceErr(long); len(got) != 160 {
		t.Fatalf("summary must be length-capped, got %d", len(got))
	}
}
