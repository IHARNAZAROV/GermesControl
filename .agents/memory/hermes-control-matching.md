---
name: Hermes Control cross-source matching
description: How real Сайт/ILVO/Kufar records get matched and compared without false-positive noise; read before touching src/main/compare.js, parsers.js, or schema.js in this project.
---

## Matching key
Real records from Сайт, ILVO CRM, and Kufar never share a technical ID. The
reliable join key across all three is the **contract number** (normalized —
strip "Договор №"/"от <date>" down to the core token, e.g. "1/1"). Address is
only a fallback for records missing a contract number or where it doesn't
match.

**Why:** verified directly against real exports — the vast majority of
records line up by contract number; shared IDs don't exist in any real
source.

## Field comparison must be forgiving
Comparing `city`/`address`/`title` naively (case-insensitive string equality)
produces near-100% false-positive "mismatch" rates on real data — it is not
a parsing bug, it reflects genuine cross-system conventions:
- Сайт's `city` field often uses the **district** name (e.g. "Лидский
  район"), while ILVO/Kufar use the **settlement** name (e.g. "Огородники").
  These will never textually match even though they describe the same
  object correctly.
- ILVO/Kufar addresses are frequently a shorter, cleaner subset of Сайт's
  fuller address string (e.g. "Октябрьская, 9" vs "ул. Октябрьская, 9, пос.
  Первомайский, Дубровенский сельсовет"), and house/block numbers sometimes
  have inconsistent internal spacing ("16к2" vs "16к 2").
- `title` is independently generated per source and is never expected to
  match at all.

**How to apply:** `city` and `title` are marked `compare: false` in
`OBJECT_FIELDS` (schema.js) — do not re-enable naive comparison on them.
`address` comparison in compare.js's `fieldsDiffer` uses token-subset
containment first, then a whitespace-stripped substring check, before
flagging a real mismatch — keep both checks if address comparison is ever
reworked, or the noise returns.

## House and corpus notation

For this project's address feeds, `6/2`, `6к2`, `6к 2`, `6-2`, and
`6 корпус 2` represent the same house/corpus notation. Apply the same
normalization in matching and field comparison, without equating different
corpus numbers or dropping a known corpus.

**Why:** the user supplied the same Пролыгина property with these different
source conventions. Treating slash notation differently caused a false
address error, while losing the compact corpus during text extraction
created a separate unconfirmed Bizlida record.

**How to apply:** preserve literal house letters such as `6а`; treat `к`
as a corpus marker only when followed by its number. Do not infer a corpus
number absent from the source.

## Unicode normalization caveat
JavaScript `\b` is ASCII-oriented even with the `u` flag, so it is not a
reliable boundary for Cyrillic words or abbreviations such as `Договор` and
`ул`. Use explicit lookarounds or whitespace/punctuation boundaries in
normalizers.

**Why:** contract and address fixtures exposed silent failures where Cyrillic
prefixes were left in the value, preventing otherwise equivalent records from
matching.

**How to apply:** whenever changing `extractContractKey` or
`cleanLocationText`, test both Cyrillic and Latin variants instead of relying
on `\b` around Cyrillic text.

## Free-text area units
When normalizing Russian area units in descriptions, use explicit letter/digit
lookarounds. A global replacement of the standalone-looking Cyrillic `м`
without boundaries also changes words such as `дом` and can create false
numeric matches.

**Why:** ILVO descriptions mix `м²`, `м2`, and `кв. м`; an unbounded unit
replacement once transformed ordinary words before area extraction.

**How to apply:** normalize only `м²`/`м2`/standalone `м`/`кв. м`, then prefer
explicit total-area phrases before any short-form fallback.

## Price as supporting evidence
Price is a corroborating signal, not a standalone identity key. Use it to
strengthen and disambiguate an address match; without a contract or address,
require at least two strong property attributes alongside the price.

**Why:** the same price can occur for unrelated listings, while legitimate
cross-source listings can differ slightly in price and must still be grouped
so the price discrepancy is reported inside one object.

**How to apply:** keep price-only pairs separate; allow address matches with
different prices so price mismatches remain visible to the comparison report.

## Deal type provenance
`dealType` must come from an explicit source field only. In particular, an ILVO
description is free text and may mention аренда without describing the current
deal; missing deal type remains null and is not a mismatch.

**Why:** inferring `Аренда` from any occurrence of a word in `Описание` created
false discrepancies, while defaulting missing values to `Продажа` fabricated
data during imports.

**How to apply:** accept explicit deal columns/keys such as `dealType`,
`Тип сделки`, or `Операция`; normalize their Russian/English values, but never
scan descriptions or silently default an absent value.

## Descriptor fallback safety
The general price-plus-attributes fallback may join records only when the prices match,
at least two strong attributes are available and all available strong
attributes agree. A known conflict in type, rooms, or total area blocks the
fallback.

**Why:** two unrelated listings can have similar prices and areas; allowing a
partial attribute match pulled a different object into an existing group and
created several downstream false errors.

**How to apply:** treat contract as the primary key and address as the normal
fallback; use descriptors only as a conservative last resort with conflict
rejection.

For Bizlida, a stale price must not prevent recognition when location and
independent property details establish identity. The stricter price-independent
route requires substantially more evidence than the price-supported route;
never relax location or known-conflict safeguards just to increase coverage.

**Why:** the comparison is meant to discover stale prices. Making equal price
an unconditional prerequisite hides price discrepancies behind false missing ads.

**How to apply:** keep price comparison against ILVO separate from identity.
Treat unmatched Bizlida-only records as unconfirmed warnings, not proof of
absence from the agency's base, including in counts and exports.

## Duplicate presentation keys
The normalized contract key is also the deduplication key for repeated rows
inside one source and for the contract registry itself. A source/reference ID
or a missing object link must never create a second visible row for the same
contract; the user-facing identity is the object's ordinal number and its
human-readable title.

**Why:** the same contract can arrive once as `41/1` and once as
`Договор 41/1 от <date>`, while reference IDs are absent or differ between
exports. Treating those as separate records inflated a roughly 60-object set
to 127 rows.

**How to apply:** normalize with `extractContractKey` before grouping or
building contract rows; retain technical IDs only for internal linking and
never expose them in tables or exports.

## Kufar feed schema
The real static Kufar feed (URL is the `kufarXmlUrl` default in
dataStore.js) is `<uedb><records><record>...</record></records></uedb>`,
not a generic `<feed><offer>`/`<ads><ad>` structure. Contract number comes
straight from `<re_contract>` (reliable). Explicit `<address>` tags are rare
(~1 in 48 records); location is otherwise only guessable from `<subject>`
(never from `<body>`, which always ends in the agency's own boilerplate
office address that would otherwise get misread as the listing's address).

### Subject street abbreviations
Kufar subjects can abbreviate a street with an initial and include the house
or corpus after the street, for example `по ул. Л. Чайкиной` or
`по ул. Машерова,23 корп.1`. The extractor must preserve periods inside the
street name and must not stop at the first punctuation mark.

**Why:** the first implementation treated the period after `Л.` as the end
of the address and returned only `ул. Л`, producing a false address mismatch
against the full site/ILVO address.

**How to apply:** extract the full subject suffix after `ул.`/`улица` (also
supporting `на улице` and a standalone street marker), trim only terminal
punctuation/parentheticals, and let address comparison accept a one-letter
street initial when the remaining tokens agree.

## Demo data must not leak into imports
The initial demo state includes a synthetic contract registry so the contract
checks have examples immediately. A real source import must clear demo sources,
the demo registry, and any saved report before the next check; real reports
derive contracts from the current source records instead.

**Why:** the demo generator intentionally creates hundreds of numbered
contracts, which can look like real agency data when a user imports only one
source and the old demo state remains alongside it.

**How to apply:** preserve the demo registry only when all three source
metadata records are explicitly marked as demo; never merge it into a report
for real imported data.

## Bizlida export constraints

The user confirmed that Bizlida export prices are BYN. They explicitly require
Bizlida to participate in all listing comparisons/statistics, but never in
contract checks. The newer detailed export has no dedicated contract column,
but some listings embed a contract number in the full description; the user
wants that number used only as a fallback matching key when the address is not
specific enough. Current exports always contain one worksheet; a second tab in
one supplied workbook was accidental.

**Why:** the user supplied a headerless, seven-column scraped listing export
with shortened descriptions, then a detailed six-column export with full
descriptions. In a sample of 40 current listings, only 22 had an explicit
contract marker. The user confirmed the detailed export always has one sheet;
the duplicate tab was a mistake. Many ads omit a house number or any address,
so apparent absence can mean there was not enough information for an
unambiguous match.

**How to apply:** preserve unknown fields as unknown; do not invent house
numbers, default every locality to Lida, or use the agency's boilerplate office
address. Do not resolve equal-strength candidates by list order. Settlement
information may be inside another source's full address even when its city
field contains only the district.

Use an explicit «Договор …» marker from the full description as a separate
matching key, only when a specific house-level address is unavailable. Keep
Bizlida excluded from contract-presence, contract-form, and missing-contract
checks; absence of a description contract is not an error. A complete,
conflicting address still blocks this fallback.

For incomplete Bizlida addresses, favor an unconfirmed match over falsely
confirming coverage. Same town/street + same price + a generic property type
is not enough; available room counts and areas must not contradict any
source in the existing group.

**Why:** a false positive hides a genuinely missing advertisement. A sole
candidate can still be the wrong property; checking only for tied candidates
does not protect against this.

**How to apply:** require property-specific corroboration for incomplete
addresses and include negative cases with a single conflicting candidate,
not just ambiguity between two candidates.

Locationless Bizlida records must not be joined just by price, type, and rooms.
Use independently corroborated dimensions or multiple property-specific details;
missing location is not evidence that two locations agree. SNB area is distinct
from total area, and garden houses may be called either Дом or Дача.

**Why:** generic apartment attributes can coincide for unrelated listings,
whereas comparing SNB against total area or treating garden classifications as
incompatible also creates unnecessary missed matches.

**How to apply:** use explicit source text, preserve absent information, and
keep equal-strength candidates unconfirmed rather than choosing by order.

## Completeness before absence

Treat automatic Bizlida acquisition as all-or-nothing. A failed or
unverifiable crawl is not evidence that advertisements have disappeared.
An unexpected zero-agency result requires review rather than replacing
the last successful snapshot.

**Why:** this product uses missing advertisements to identify publication
problems. Accepting a partial or unexpectedly empty scrape would create
false missing-listing errors across the agency's inventory.

**How to apply:** retain the last successful source and its actual timestamp
on acquisition failures; run a new comparison only after a complete import.
Keep acquisition failure distinct from a comparison failure after data
has already been successfully saved.

## Ambiguity and conflicting evidence (all sources)
Without a contract match: two different house-level addresses never join on
price/area/rooms alone, a street without a house number needs property
corroboration, and equally good candidates are never resolved by row order.
Uncertainty is tracked per source, so absence is only withheld where a
candidate actually exists.

**Why:** a false merge hides a missing advertisement; the user asked to
minimize errors. Marking the whole object uncertain would also hide real gaps
on unrelated platforms.

**How to apply:** keep these guards when tuning coverage; contract stays the
primary key even when addresses disagree.
