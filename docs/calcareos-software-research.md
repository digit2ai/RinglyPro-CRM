# Calcáreos: software that already exists (market research, 2026-11-30)

Question: is there software that already does what we proposed to Calcáreos?
That is: tenders by email (Licify), a suggested bid price, plan takeoff into a breakdown (despiece), slab nesting and cut programming, waste and remnant (retales) inventory, and integration with Fomplus ERP Cloud.

Short answer: **every piece exists separately, mostly as US or Spanish tools. No product joins them, and none connects to Fomplus or Licify.**

Caution: most sources are buyer guides published by vendors who sell competing products, and prices are reported, not official. Confirm prices with each vendor.

## By workflow step

| Step | Existing tools | Approx. price | Gap for Calcáreos |
|---|---|---|---|
| Tender by email, absorbed into the system (Licify) | None found | n/a | Nobody reads Licify or tender email. **Ours.** |
| Suggested bid price | CounterGo (Moraware), 2cm.ai, Counterly, SlabOS, PresupuestAPP (Spain) | from free (3 quotes/mo) to ~$300/seat/mo | Priced in USD/EUR with US/Spain rules; does not learn from Calcáreos' history |
| Architectural plans to quantities (takeoff) | Counterly (PDF/JPG/PNG), 2cm.ai, SlabOS (beta), BuildVision AI ($299/seat/mo), Exayard | ~$300/seat/mo | An independent source rates it "Emerging": weak on scanned sheets, edges and splashes still done by hand, scale confirmed per sheet |
| Despiece + nesting + cut programming | Slabsmith, iCounterSoft Pro (DXF despiece), Counterly, DDX EasySTONE, Breton XpressTop / Sphera | Slabsmith ~$300-600/mo or $5-15K | EasySTONE and Breton are tied to a CNC machine |
| Slab and remnant (retales) inventory | Slabsmith (strongest), Moraware Inventory (weak on remnants), Slabwise, StoneApp, Breton XpressTop | Moraware + Slabsmith ~$700-1,400/mo | iCounterSoft has NO inventory (planned for Oct 2026) |
| Full stone ERP | Stone Profit Systems | from ~$20K; one review says $150-400K in year one | Aimed at US shops with 25+ employees; it would REPLACE Fomplus, not connect to it |
| Fomplus ERP Cloud integration | None | n/a | Undocumented API. **Ours.** |
| Customer 3D/AR showroom | Slabcloud | not published | Optional |

## What this means

1. **Buying a US suite (Moraware + Slabsmith, or Stone Profit)** means USD pricing, English-first software, and US workflows. It also means a second system of record next to Fomplus, or replacing Fomplus. It still leaves Licify, tender pricing and Fomplus uncovered.
2. **Spanish tools** (iCounterSoft, EasySTONE, Breton, Verial): iCounterSoft does despiece but has no inventory; EasySTONE and Breton need their CNC; Verial does no despiece at all.
3. **AI plan takeoff is real but young.** It gives a first draft that a person must review. That is how our proposal already frames it.
4. **No tool found covers Latin America, Fomplus or Licify.** Those three are the reason the custom layer exists.

## Recommendation: hybrid, not build everything

- **Build (ours):** tender email intake (Licify), bid suggestion from Calcáreos' own history, the Fomplus connector with human approval of every write, and the single end-to-end flow.
- **Evaluate buy or integrate for the heavy geometry:** the nesting engine and slab/remnant inventory (Slabsmith, Counterly, or the software of the CNC they already own). Check what machine and CAM Calcáreos already uses; if it is Breton or a DDX-based CNC, use that instead of rebuilding nesting.
- **Next step:** ask Calcáreos which CNC/CAM and software they run today. Then request demos of Counterly and Slabsmith using one real Calcáreos plan set, and measure the takeoff by hand against them.

## Sources

- https://dynamicstonetools.com/blogs/news/stone-fabrication-software-quoting-scheduling-and-job-tracking-guide
- https://dynamicstonetools.com/blogs/news/ai-powered-estimating-for-stone-shops-best-software-tools-for-2026
- https://slabwise.com/guides/what-is-the-best-countertop-business-management-software
- https://slabwise.com/guide/countertop-software-buyers-guide-2026
- https://slabwise.com/best/slab-inventory-management
- https://slabwise.com/best/remnant-management
- https://slabwise.com/guides/what-software-is-used-for-countertop-takeoffs
- https://slabwise.com/reviews/stone-profit-systems-review
- https://www.noriastrata.com/en/blog/best-slab-inventory-software-2026
- https://stonemagnet.com/blog/stone-fabrication-software-compared/
- https://www.getapp.com/operations-management-software/a/stone-profit-system/
- https://www.capterra.com/p/147781/Stone-Profit-System/
- https://programa-de-gestion.com/sector/software-de-gestion-comercial-para-marmoles-y-granitos/
- https://www.icountersoft.com/es
- https://www.ddxgroup.com/es/software/piedra/easystone/
- https://breton.it/en_na/products/software/breton-xpresstop
- https://breton.it/en_na/products/software/breton-sphera
- https://presupuesta.eu/marmolistas
- https://counterly.ai/
- https://2cm.ai/ai-countertop-takeoff-software
- https://slabos.com/
- https://www.buildvisionai.com/for/countertop
- https://exayard.com/countertop-estimating-software
- https://www.stonify.io/resources/industry-knowledge/ai-in-stone-fabrication
