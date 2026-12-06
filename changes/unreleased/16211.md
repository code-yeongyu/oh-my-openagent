### Fixed

- An emergency release no longer fails its secret scan on generated bundles: files
  the release stamp rebuilds keep the base's bytes when a fix is picked, and the
  stamp rebuilds them, so the scan reads only the real change.
