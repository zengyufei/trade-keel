package config

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"strconv"
)

type kind int

const (
	kindObject kind = iota
	kindArray
	kindString
	kindNumber
	kindBool
	kindNull
)

type position struct{ line, col int }

type value struct {
	kind      kind
	line, col int
	str       string
	num       json.Number
	keys      []string
	fields    map[string]*value
	keyPos    map[string]position
	items     []*value
}

type parser struct {
	file string
	data []byte
	dec  *json.Decoder
	held *token
}

type token struct {
	tok json.Token
	off int
	err error
}

func parse(file string, data []byte) (*value, *Error) {
	if len(bytes.TrimSpace(data)) == 0 {
		return nil, &Error{File: file, Line: 1, Col: 1, Reason: "empty config file"}
	}
	p := &parser{file: file, data: data, dec: json.NewDecoder(bytes.NewReader(data))}
	p.dec.UseNumber()

	root, perr := p.parseValue()
	if perr != nil {
		return nil, perr
	}
	if tok, off, err := p.next(); err == nil {
		_ = tok
		l, c := p.lineCol(off)
		return nil, &Error{File: file, Line: l, Col: c, Reason: "unexpected data after top-level value"}
	}
	return root, nil
}

// next returns the next token and the byte offset of the token start.
func (p *parser) next() (json.Token, int, error) {
	if p.held != nil {
		t := p.held
		p.held = nil
		return t.tok, t.off, t.err
	}
	prev := p.dec.InputOffset()
	tok, err := p.dec.Token()
	cur := p.dec.InputOffset()
	if err != nil {
		return nil, int(prev), err
	}
	start := int(prev)
	if _, ok := tok.(string); ok {
		if q := bytes.IndexByte(p.data[prev:cur], '"'); q >= 0 {
			start = int(prev) + q
		}
	} else {
		start = skipSpace(p.data, int(prev))
	}
	return tok, start, nil
}

func skipSpace(data []byte, from int) int {
	i := from
	for i < len(data) {
		switch data[i] {
		case ' ', '\t', '\r', '\n':
			i++
		default:
			return i
		}
	}
	return i
}

func (p *parser) parseValue() (*value, *Error) {
	tok, off, err := p.next()
	if err != nil {
		return nil, p.syntaxError(off, err)
	}
	switch t := tok.(type) {
	case json.Delim:
		switch t {
		case '{':
			return p.parseObject(off)
		case '[':
			return p.parseArray(off)
		default:
			return nil, p.errorAt(off, "", "unexpected "+strconv.Quote(string(t)))
		}
	case string:
		l, c := p.lineCol(off)
		return &value{kind: kindString, str: t, line: l, col: c}, nil
	case json.Number:
		l, c := p.lineCol(off)
		return &value{kind: kindNumber, num: t, line: l, col: c}, nil
	case bool:
		l, c := p.lineCol(off)
		return &value{kind: kindBool, line: l, col: c}, nil
	case nil:
		l, c := p.lineCol(off)
		return &value{kind: kindNull, line: l, col: c}, nil
	}
	return nil, p.errorAt(off, "", "unexpected token")
}

func (p *parser) parseObject(off int) (*value, *Error) {
	v := &value{kind: kindObject, fields: map[string]*value{}, keyPos: map[string]position{}}
	v.line, v.col = p.lineCol(off)
	for {
		tok, koff, err := p.next()
		if err != nil {
			return nil, p.syntaxError(koff, err)
		}
		if d, ok := tok.(json.Delim); ok {
			if d == '}' {
				return v, nil
			}
			return nil, p.errorAt(koff, "", "unexpected "+strconv.Quote(string(d)))
		}
		key, ok := tok.(string)
		if !ok {
			return nil, p.errorAt(koff, "", "object key must be a string")
		}
		if _, dup := v.fields[key]; dup {
			return nil, p.errorAt(koff, key, "duplicate field")
		}
		child, cerr := p.parseValue()
		if cerr != nil {
			return nil, cerr
		}
		v.keys = append(v.keys, key)
		v.fields[key] = child
		v.keyPos[key] = p.posAt(koff)
	}
}

func (p *parser) parseArray(off int) (*value, *Error) {
	v := &value{kind: kindArray}
	v.line, v.col = p.lineCol(off)
	for {
		tok, koff, err := p.next()
		if err != nil {
			return nil, p.syntaxError(koff, err)
		}
		if d, ok := tok.(json.Delim); ok {
			if d == ']' {
				return v, nil
			}
		}
		p.held = &token{tok: tok, off: koff}
		child, cerr := p.parseValue()
		if cerr != nil {
			return nil, cerr
		}
		v.items = append(v.items, child)
	}
}

func (p *parser) syntaxError(off int, err error) *Error {
	if errors.Is(err, io.EOF) || errors.Is(err, io.ErrUnexpectedEOF) {
		return p.errorAt(off, "", "unexpected end of JSON input")
	}
	var se *json.SyntaxError
	if errors.As(err, &se) {
		pos := int(se.Offset) - 1
		if pos < 0 {
			pos = 0
		}
		return p.errorAt(pos, "", "invalid JSON: "+se.Error())
	}
	return p.errorAt(off, "", "invalid JSON: "+err.Error())
}

func (p *parser) errorAt(off int, path, reason string) *Error {
	l, c := p.lineCol(off)
	return &Error{File: p.file, Line: l, Col: c, Path: path, Reason: reason}
}

func (p *parser) posAt(off int) position {
	l, c := p.lineCol(off)
	return position{line: l, col: c}
}

func (p *parser) lineCol(off int) (int, int) {
	if off < 0 {
		off = 0
	}
	if off > len(p.data) {
		off = len(p.data)
	}
	line, col := 1, 1
	for _, b := range p.data[:off] {
		if b == '\n' {
			line++
			col = 1
		} else {
			col++
		}
	}
	return line, col
}
