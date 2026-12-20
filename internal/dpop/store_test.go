package dpop

import (
	"context"
	"testing"
	"time"
)

func TestStoreRejectsExpiredAndMalformedReplay(t *testing.T) {
	s, e := NewPersistentStore(privateStateDirectory(t))
	if e != nil {
		t.Fatal(e)
	}
	n := time.Now()
	s.now = func() time.Time { return n }
	b := digest("b")
	if _, e = s.Challenge(context.Background(), b, n); e == nil {
		t.Fatal("expired accepted")
	}
	x, e := s.Challenge(context.Background(), b, n.Add(time.Minute))
	if e != nil {
		t.Fatal(e)
	}
	if _, e = s.Consume(context.Background(), b, x, "bad", n.Add(time.Minute)); e == nil {
		t.Fatal("malformed replay accepted")
	}
}
