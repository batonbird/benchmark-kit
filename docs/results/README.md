# About these files

Quota readings are as the contributor typed them. Three annotations were added later:

- `quota.unsettledMeter: true`: the closing reading was taken without a settle wait. The plan meter lags by minutes, so it is left out of plan-percentage averages.
- `meterWaitSec: 180`: logged as settled for 3 minutes or more before the closing reading.
- `quota.otherUse: true` (Sonnet files): the same account was being used for other work at about that time, so the reading is left out of plan-percentage averages.

Exact start times were removed from the December 2026 files for the contributor's privacy.

Older fingerprints: the three `kitVersion: "0.1.0"` files (14 Dec 2026) carry an older kind of `sha256` that did not cover the `hidden` check field.
It differs from today's fingerprint, but the task fields it did cover are unchanged.

Discarded runs: On Frontier and Frontier-Py, Muse Ember 1.1 Free run 1 (3/8 and 2/6 clean) was discarded after we fixed a bug in our OpenCode sandbox. Those two files are not published, so runs 2 and 3 are shown. Hard had no discarded run.

Pass and fail results, token counts and API dollars from all of these files still count.
