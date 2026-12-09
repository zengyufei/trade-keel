package stream

import (
	"testing"
	"time"
)

func TestOptionsFromEnvironmentReadsTheThreeAdjustableValues(t *testing.T) {
	t.Setenv(RetentionEnv, "64")
	t.Setenv(SendQueueEnv, "128")
	t.Setenv(HeartbeatEnv, "3")
	options, err := OptionsFromEnvironment()
	if err != nil {
		t.Fatal(err)
	}
	if options.Retention != 64 || options.SendQueue != 128 || options.Heartbeat != 3*time.Second {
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

// TestOptionsFromEnvironmentRefusesAQueueSmallerThanTheWindow keeps the
// invariant that makes a cursor inside the retained window servable: a
// replay of the whole window has to fit into the send queue.
func TestOptionsFromEnvironmentRefusesAQueueSmallerThanTheWindow(t *testing.T) {
	t.Setenv(RetentionEnv, "1024")
	t.Setenv(SendQueueEnv, "256")
	if _, err := OptionsFromEnvironment(); err == nil {
		t.Fatal("a send queue smaller than the retained window was accepted")
	}
}

// TestDefaultsKeepTheQueueAtLeastAsLargeAsTheWindow pins the default
// invariant of the two adjustable values.
func TestDefaultsKeepTheQueueAtLeastAsLargeAsTheWindow(t *testing.T) {
	if DefaultSendQueue < DefaultRetention {
		t.Fatalf("the default send queue %d is smaller than the default retained window %d", DefaultSendQueue, DefaultRetention)
	}
}

// TestWithDefaultsRaisesAQueueSmallerThanTheWindow covers the programmatic
// path: a queue that states a smaller value is raised to the retained
// window, which is the safe direction.
func TestWithDefaultsRaisesAQueueSmallerThanTheWindow(t *testing.T) {
	options := Options{Retention: 64, SendQueue: 8}.withDefaults()
	if options.SendQueue != 64 {
		t.Fatalf("send queue=%d, want 64", options.SendQueue)
	}
	if err := options.Validate(); err != nil {
		t.Fatal(err)
	}
}
