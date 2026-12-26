# PromoFull samples

Trimmed from the files each chain published on 2026-12-26 (Israel time), downloaded through the fetch paths in
`src/feeds.js`. Each holds 2-3 promotions with at most 2 items each. Public product and promotion data only.

`tiv_taam.synthetic.xml` is **invented**: the Tiv Taam portal listed only `Stores` files, so its layout is
assumed to match the other Cerberus chains and is unverified.

## Fields

| Chain | Start | End | Hours | Days | `RedemptionLimit` (promotion) | `MaxQty` (item) |
|---|---|---|---|---|---|---|
| shufersal | `PromotionStartDateTime` | `PromotionEndDateTime` | empty | empty | `0` = none | empty = none |
| rami_levy | `PromotionStartDateTime` | `PromotionEndDateTime` | empty or repeats the time | empty | empty = none | empty = none |
| carrefour | `PromotionStartDateTime` | `PromotionEndDateTime` | empty or repeats the time | `6` seen | empty = none | empty = none |
| ampm | `PromotionStartDateTime` | `PromotionEndDateTime` | empty | empty | empty = none | always empty |
| keshet | `PromotionStartDateTime` | `PromotionEndDateTime` | empty or repeats the time | empty | empty = none | always empty |
| hazi_hinam | `PromotionStartDateTime` | `PromotionEndDateTime` | empty | empty | empty = none | empty = none |
| wolt_market | `PromotionStartDate` + `PromotionStartHour` | `PromotionEndDate` + `PromotionEndHour` | always set | none | always empty | empty = none |
| tiv_taam (assumed) | `PromotionStartDateTime` | `PromotionEndDateTime` | - | - | empty = none | empty = none |

- Dates are ISO (`2026-12-26T23:59:00.000`, or `2026-12-26` for Wolt). Hours are `HH:MM:SS.mmm`.
- **Days:** `1` = Sunday ... `7` = Saturday. Only `6` was seen: Carrefour bakery discounts starting at 12:00, which
  fits Friday afternoon. No file had more than one day, so the list format is assumed.
- **Hours:** without `PromotionDays` they bound the whole period. With `PromotionDays` they are read as a window
  repeated on each of those days (the Carrefour sample starts on a Sunday at 12:00 but applies on day `6`).
  A window that ends before it starts (`22:00`-`02:00`) crosses midnight and belongs to the day it opened; none was seen.
  When such a window has an end date without a time, the sale ends the day after that date, at the end hour.
- **`MaxQty`** counts units (kg for weighted items): descriptions such as "מוגבל ל3" carry `MaxQty` 3.
- **`RedemptionLimit`** counts redemptions: Hazi Hinam "2 ק"ג ב 50" has `MinQty` 2, `RedemptionLimit` 4, `MaxQty` 8.
  Weighted items in Rami Levy and Carrefour have a nominal `MinQty` of `0.010`; there the limit equals `MaxQty`, so a
  redemption below one unit counts as one unit.
- **`MinPurchaseAmount`** sits in `<Group>`, not in the promotion header, and applies to that group's items only
  (Keshet: `100.00` on "בקניה 100 שח קבל צידנית"; `0.00` = none).
- **Empty file:** none was seen. An empty `<Promotions>` container (open and close tags, or self-closed) is assumed.
  Every real file uses `<Promotions>`.
