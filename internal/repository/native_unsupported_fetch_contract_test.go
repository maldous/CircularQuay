//go:build !linux

package repository

import (
	"context"
	"path/filepath"
	"strings"
	"testing"

	"github.com/maldous/CircularQuay/internal/fault"
	"github.com/maldous/CircularQuay/internal/model"
)

func TestNativeRepositoryFetchUnsupportedPlatformRefusesBeforeGit(t *testing.T) {
	directory := privateRepositoryDirectory(t, "cache")
	signers := filepath.Join(privateRepositoryDirectory(t, "trust"), "allowed-signers")
	// Only the protected nonempty file is needed for opening the store. It
	// cannot be used for Git signature work because quota must refuse first.
	writeProtectedRepositoryFixture(t, signers, []byte("synthetic unused signers"))
	repo := model.Repository{
		Directory:          directory,
		URL:                "https://example.invalid/owned.git",
		Ref:                "refs/heads/data",
		InitialCommit:      strings.Repeat("a", 40),
		AllowedSignersFile: signers,
	}
	for _, run := range []func() (string, error){
		func() (string, error) { return Fetch(context.Background(), repo) },
		func() (string, error) { return FetchPinned(context.Background(), repo, repo.InitialCommit) },
	} {
		commit, err := run()
		assertRepositoryRefusalFault(t, err, fault.Unsupported, "disk_quota")
		if commit != "" {
			t.Fatal("unsupported native fetch returned a commit")
		}
		for _, name := range []string{"fetch.lock", ".fetch-tmp", "objects.git", "accepted.json", "releases"} {
			assertRepositoryRefusalAbsent(t, filepath.Join(directory, name))
		}
	}
}
