package stream

import (
	"testing"
	"time"
)

func TestOptionsFromEnvironmentReadsTheThreeAdjustableValues(t *testing.T) {
	t.Setenv(RetentionEnv, "64")
	t.Setenv(SendQueueEnv, "8")
	t.Setenv(HeartbeatEnv, "3")
	options, err := OptionsFromEnvironment()
	if err != nil {
		t.Fatal(err)
	}
	if options.Retention != 64 || options.SendQueue != 8 || options.Heartbeat != 3*time.Second {
		t.Fatalf("options=%+v", options)
	}
}

func TestOptionsFromEnvironmentKeepsTheDefaults(t *testing.T) {
	t.Setenv(RetentionEnv, "")
	t.Setenv(SendQueueEnv, "")
	t.Setenv(HeartbeatEnv, "")
	options, err := OptionsFromEnvironment()
	if err != nil {
		t.Fatal(err)
	}
	if options.Retention != DefaultRetention || options.SendQueue != DefaultSendQueue || options.Heartbeat != DefaultHeartbeat {
		t.Fatalf("options=%+v", options)
	}
}

func TestOptionsFromEnvironmentRefusesAnInvalidValue(t *testing.T) {
	t.Setenv(RetentionEnv, "many")
	if _, err := OptionsFromEnvironment(); err == nil {
		t.Fatal("an invalid retention was accepted")
	}
}
