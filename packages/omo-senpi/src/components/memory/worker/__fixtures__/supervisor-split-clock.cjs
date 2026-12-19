// Pin one observer below the deadline without pausing its event loop or its independent kill timer.
if (process.argv.includes("--child-bootstrap")) {
  process.env.OMO_MEMORY_SUPERVISOR_CLOCK_PATH = process.env.TEST_BOOTSTRAP_CLOCK
}
