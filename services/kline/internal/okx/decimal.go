package okx

import "strings"

// Decimal strings never pass through a float. The syntax check accepts an
// optional sign so a malformed value is reported as a syntax problem, and the
// value check then requires the unsigned form the candle table stores.

// DecimalSyntax reports whether s is a decimal literal: an optional sign, at
// least one digit, and at most one dot with digits on both sides. Exponent
// notation, NaN and Inf are all refused.
func DecimalSyntax(s string) bool {
	if s == "" {
		return false
	}
	index := 0
	if s[0] == '+' || s[0] == '-' {
		index = 1
	}
	integerDigits := 0
	fractionDigits := 0
	dot := false
	for ; index < len(s); index++ {
		char := s[index]
		switch {
		case char >= '0' && char <= '9':
			if dot {
				fractionDigits++
			} else {
				integerDigits++
			}
		case char == '.' && !dot:
			dot = true
		default:
			return false
		}
	}
	if integerDigits == 0 {
		return false
	}
	if dot && fractionDigits == 0 {
		return false
	}
	return true
}

// DecimalUnsigned reports whether s already has the unsigned form the candle
// table stores.
func DecimalUnsigned(s string) bool {
	if s == "" {
		return false
	}
	dot := false
	integerDigits := 0
	fractionDigits := 0
	for index := 0; index < len(s); index++ {
		char := s[index]
		switch {
		case char >= '0' && char <= '9':
			if dot {
				fractionDigits++
			} else {
				integerDigits++
			}
		case char == '.' && !dot:
			dot = true
		default:
			return false
		}
	}
	if integerDigits == 0 {
		return false
	}
	if dot && fractionDigits == 0 {
		return false
	}
	return true
}

// CompareDecimal orders two unsigned decimal strings. It returns -1 when a is
// smaller than b, 0 when they are equal and 1 when a is larger.
func CompareDecimal(a, b string) int {
	aInt, aFrac := splitDecimal(a)
	bInt, bFrac := splitDecimal(b)
	if len(aInt) != len(bInt) {
		if len(aInt) < len(bInt) {
			return -1
		}
		return 1
	}
	if aInt != bInt {
		if aInt < bInt {
			return -1
		}
		return 1
	}
	width := len(aFrac)
	if len(bFrac) > width {
		width = len(bFrac)
	}
	aFrac = aFrac + strings.Repeat("0", width-len(aFrac))
	bFrac = bFrac + strings.Repeat("0", width-len(bFrac))
	if aFrac == bFrac {
		return 0
	}
	if aFrac < bFrac {
		return -1
	}
	return 1
}

// splitDecimal splits an unsigned decimal into its integer and fraction
// parts, with the integer part stripped of leading zeros.
func splitDecimal(value string) (string, string) {
	integer := value
	fraction := ""
	if index := strings.IndexByte(value, '.'); index >= 0 {
		integer = value[:index]
		fraction = value[index+1:]
	}
	trimmed := strings.TrimLeft(integer, "0")
	if trimmed == "" {
		trimmed = "0"
	}
	return trimmed, fraction
}
