package syncer

import (
	"fmt"
	"strings"
)

// QuoteTOMLString encodes a string as an RFC TOML basic string literal.
func QuoteTOMLString(s string) string {
	var b strings.Builder
	b.Grow(len(s) + 2)
	b.WriteByte('"')
	for _, r := range s {
		switch r {
		case '\\':
			b.WriteString(`\\`)
		case '"':
			b.WriteString(`\"`)
		case '\b':
			b.WriteString(`\b`)
		case '\f':
			b.WriteString(`\f`)
		case '\n':
			b.WriteString(`\n`)
		case '\r':
			b.WriteString(`\r`)
		case '\t':
			b.WriteString(`\t`)
		default:
			if r < 0x20 || r == 0x7f {
				fmt.Fprintf(&b, `\u%04X`, r)
			} else {
				b.WriteRune(r)
			}
		}
	}
	b.WriteByte('"')
	return b.String()
}

// FormatTOMLKey emits a lossless TOML table key: bare when valid [A-Za-z0-9_-]+, quoted otherwise
// so distinct Profile names such as "a.b" and "a_b" never collide into duplicate TOML tables.
func FormatTOMLKey(s string) string {
	if s == "" {
		return QuoteTOMLString("")
	}
	for _, r := range s {
		if !((r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9') || r == '-' || r == '_') {
			return QuoteTOMLString(s)
		}
	}
	return s
}
