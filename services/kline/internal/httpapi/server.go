// Package httpapi serves the REST history query of the market data
// contract. The server owns the transport only: it checks the contract
// version of the request, hands the parameters to the history service and
// renders the frozen envelope. It never answers with a field the contract
// does not list.
package httpapi

import (
	"errors"
	"fmt"
	"log"
	"net/http"
	"net/url"
	"sync/atomic"
	"time"

	"github.com/zengyufei/trade-keel/services/kline/internal/contract"
	"github.com/zengyufei/trade-keel/services/kline/internal/history"
)

const (
	// KlinesPath is the path of the history query.
	KlinesPath = "/api/v1/klines"
)

// Server serves the history query over HTTP.
type Server struct {
	service  *history.Service
	now      func() time.Time
	sequence atomic.Uint64
	logger   *log.Logger
}

// NewServer builds the REST server. The clock is injected so the request
// identity and the data age are testable.
func NewServer(service *history.Service, now func() time.Time, logger *log.Logger) *Server {
	return &Server{service: service, now: now, logger: logger}
}

// Handler returns the HTTP handler of the server.
func (s *Server) Handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc(KlinesPath, s.handleKlines)
	mux.HandleFunc("/", s.handleUnknownPath)
	return mux
}

// KlinesHandler returns the handler of the history query alone. A caller
// that serves more than one contract surface mounts it next to the other
// handlers instead of using Handler.
func (s *Server) KlinesHandler() http.Handler {
	return http.HandlerFunc(s.handleKlines)
}

// UnknownPathHandler refuses every path outside the contract surface. A
// caller that mounts its own multiplexer uses it as the catch all.
func (s *Server) UnknownPathHandler() http.Handler {
	return http.HandlerFunc(s.handleUnknownPath)
}

// handleUnknownPath refuses every path outside the contract surface. The
// contract lists no other resource, so an unknown path is an invalid
// request and never a second, undocumented answer.
func (s *Server) handleUnknownPath(w http.ResponseWriter, r *http.Request) {
	s.writeError(w, s.nextRequestID(), contract.NotFound(contract.CodeInvalidRequest))
}

// handleKlines answers the history query.
func (s *Server) handleKlines(w http.ResponseWriter, r *http.Request) {
	requestID := s.nextRequestID()
	if r.Method != http.MethodGet {
		w.Header().Set("Allow", http.MethodGet)
		s.writeError(w, requestID, contract.NewError(contract.StatusMethodNotAllowed, contract.CodeInvalidRequest))
		return
	}
	versions := r.Header.Values(contract.VersionHeader)
	if len(versions) > 1 || !contract.Compatible(r.Header.Get(contract.VersionHeader)) {
		s.writeError(w, requestID, contract.Conflict(contract.CodeContractVersionUnsupported))
		return
	}
	values, err := url.ParseQuery(r.URL.RawQuery)
	if err != nil {
		s.writeError(w, requestID, contract.BadRequest(contract.CodeInvalidRequest))
		return
	}
	request, apiErr := history.ParseRequest(values, s.now().UTC())
	if apiErr != nil {
		s.writeError(w, requestID, apiErr)
		return
	}
	response, err := s.service.Execute(r.Context(), requestID, request)
	if err != nil {
		var contractErr *contract.APIError
		if errors.As(err, &contractErr) {
			s.writeError(w, requestID, contractErr)
			return
		}
		s.logf("history request %s failed", requestID)
		s.writeError(w, requestID, contract.NewError(contract.StatusInternalServerError, contract.CodeInvalidRequest))
		return
	}
	s.writeResponse(w, response)
}

// writeResponse renders the successful envelope.
func (s *Server) writeResponse(w http.ResponseWriter, response contract.Response) {
	body, err := contract.MarshalResponse(response)
	if err != nil {
		s.logf("history response could not be encoded: %v", err)
		s.writeError(w, response.RequestID, contract.NewError(contract.StatusInternalServerError, contract.CodeInvalidRequest))
		return
	}
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set(contract.VersionHeader, contract.Version)
	w.WriteHeader(contract.StatusOK)
	_, _ = w.Write(append(body, '\n'))
}

// writeError renders the error envelope of the contract. The message is the
// fixed short sentence of the stable code, so an error never carries a
// path, a SQL fragment or a credential.
func (s *Server) writeError(w http.ResponseWriter, requestID string, apiErr *contract.APIError) {
	envelope := apiErr.Envelope(requestID, history.FormatTime(s.now().UTC()))
	body, err := contract.MarshalError(envelope)
	if err != nil {
		http.Error(w, `{"error":{"code":"invalid_request"}}`, contract.StatusInternalServerError)
		return
	}
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set(contract.VersionHeader, contract.Version)
	w.WriteHeader(apiErr.Status)
	_, _ = w.Write(append(body, '\n'))
}

// nextRequestID returns the identity of the next request. The identity
// carries the day and a per process counter, so a log line can be traced
// back to one request.
func (s *Server) nextRequestID() string {
	sequence := s.sequence.Add(1)
	return fmt.Sprintf("req-%s-%04d", s.now().UTC().Format("20060102"), sequence)
}

// logf writes one server log line.
func (s *Server) logf(format string, args ...any) {
	if s.logger == nil {
		return
	}
	s.logger.Printf(format, args...)
}
