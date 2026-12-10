# The tests' persona

The unit and integration tests run against this folder, not against your
`persona/`: `vitest.config.ts` points `@persona` (and `PERSONA_DIR`) here. So
you can change everything in `persona/` and the tests still pass.

It holds the settings of the site this template came from, sarwech.com
(`site.yaml`, all of it public on that site), a short `agent.md` and the radio
stations. Some tests check facts from it by name (a job, a book, a link), which
is why they stay with these files.

To test against your own content instead, copy your `persona/site.yaml`,
`agent.md` and `radio.json` here and update the assertions that name things
(`npm test` points at each one that fails). Or delete this folder's contents
and the tests that check named facts; the rest test the engine, whoever it is
about.
