# Fees and eligibility recheck, 30 November 2026

Facts plan, wave 1 (`FACTS_CMS_TOOLS_PLAN_2026-11.md`). The evidence file is `FACTS_RECHECK_2026-11-30.json`. It holds every official value per program, with its source address, page fingerprint, the value on the live site the same day, and the differences.

## How it was checked

- **Sources:** all 30 official program pages and the two new Manipal prospectus files (2026-27; both changed since October).
- **Fetching:** pages were read directly from India.
  - Amity's Eligibility tab was read in a headless browser, as a visitor sees it.
  - Amity's pages were also read from outside India, to look for international prices.
- **Live site:** the same day, unnatividya.com's published catalog was read from its own pages.
- **Fee basis:** base tuition before discounts. Nothing was converted between currencies.

## Fees

| | Result |
|---|---|
| Correct on the live site, including international fees | 12 programs: all 9 SMU, plus MUJ MBA, MA Economics and M.Com |
| Indian fee out of date on the live site | MUJ BBA, BCA and B.Com, MCA and MSc Mathematics (raised in October); Amity MA JMC (live ₹1,30,000; official ₹1,90,000) |
| International fee out of date | MUJ MA JMC: the official NRI and foreign fees are now US$1,160 and US$1,340 (live US$1,200 and US$1,400) |
| No fee table (semester schedule and categories) on the live site | the 5 MUJ programs above, and all 12 Amity programs |
| Amity international fees | Not published by Amity; its pages show rupee prices only, even from outside India |
| SAARC (Nepal, Bhutan, Bangladesh, Sri Lanka) | Both Manipal prospectuses: these applicants pay in INR, plus the ₹500 application fee; neither says which amount. Owner decision Q4: the admin enters the amount in the CMS, with no confirm note. |
| SMU and NRIs | SMU bills NRIs (NRE/PIO status, living outside India) its international fee; that question is now closed. |
| Amity semester payments | For 8 of the 12 Amity programs, the semester payments add up to ₹200 more than the listed total. Both are shown as published; these tables are held for individual review. |

## Eligibility

What the live site has wrong or missing:

- M.Com (MUJ, SMU, Amity) says "graduation in commerce or related discipline". The universities accept a bachelor's in any subject. Amity also asks foreign applicants for 36 months of executive work experience.
- SMU MCA is missing the 50% marks rule (45% for reserved categories).
- Amity MA JMC is missing the 40% marks rule (an admission test below 40%).
- Amity BA and BA JMC are missing the English-medium requirement.
- Amity MCA adds "B.Tech/BE in a CS-related field", which Amity doesn't say.
- Most courses don't give the international (NRI and foreign) requirements, including AIU equivalence for qualifications from outside India.
- The eligibility checker has rules for one course (SMU B.Com).

Prepared for all 30 programs:
- eligibility text for Indian and international applicants;
- eligibility-checker rules. 25 answer yes or no. 5 answer "confirm" because of a condition the checker can't ask about:
  - MUJ MSc Mathematics: Mathematics must be a compulsory subject;
  - Amity MBA and MA JMC: an admission test below 40%;
  - Amity MCA: Mathematics at 10+2, or a bridge course;
  - Amity MSc Data Science: a Science degree.

Still open (published as "needs review", not verified):

| Course | Open point |
|---|---|
| SMU BA | The page accepts a 10+3 diploma; the prospectus doesn't mention it |
| Amity BA | The foreign-student section of the page is empty |
| MUJ MSc Mathematics | The programme project report's 50% marks rule was not rechecked |

## To publish

In the CMS, go to **Publishing checklist** and use **Stage prepared updates**. It makes one private revision per course, combining:
- the fee correction;
- the fee table;
- the eligibility text (marked verified unless still open);
- the checker rules.

Then publish them with **Publish submitted content**. The 8 Amity fee tables that don't add up are published from each course's revision page.
