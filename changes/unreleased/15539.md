### Fixed

- A reflection that finishes while the memory repository has uncommitted changes now keeps its validated result and merges it once the repository is clean, instead of discarding it and re-running the model; it gives up through the normal failure path after 15 minutes or on a merge conflict.
