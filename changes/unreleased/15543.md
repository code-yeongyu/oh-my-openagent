### Fixed

- An interrupted facts apply whose files were never touched now re-plans and commits its facts after another memory commit lands, instead of ending as a dirty repository and dropping the batch (#15417).
