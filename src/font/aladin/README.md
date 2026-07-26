# Iago Brand font (Aladin subset)

`aladin-iago-subset.woff2` (~1 kB) is a 4-glyph subset — exactly the
characters `I`, `a`, `g`, `o` — of **Aladin Regular** from Google Fonts,
licensed under the SIL Open Font License 1.1 (see `OFL.txt`).

The OFL declares "Aladin" a Reserved Font Name and a subset is a Modified
Version, so this font must not identify itself as "Aladin" (OFL-FAQ
2.6/3.1/3.8/5.3): its internal name table (nameIDs 1/3/4/6) is renamed to
**'Iago Brand'** during regeneration, matching the CSS family name declared
in `src/index.css`. The original copyright notice (nameID 0) and `OFL.txt`
are preserved — 'Iago Brand' is a Modified Version of Aladin and remains
licensed under the OFL 1.1 (it cannot be relicensed).

'Iago Brand' is used ONLY for the brand word "Iago" (the launcher wordmark
h1 and the "Start Iago" CTA span). No other characters have glyphs; the
Tailwind `font-brand` stack falls back to Atkinson Hyperlegible for missing
glyphs and load failures.

## Regeneration

Source: https://github.com/google/fonts/raw/main/ofl/aladin/Aladin-Regular.ttf
(do NOT commit the full TTF; only the subset ships)

    python3 -m fontTools.subset Aladin-Regular.ttf --text="Iago" --flavor=woff2 --output-file=aladin-iago-subset.woff2 --no-hinting

Then rename the internal name table (RFN compliance — see above):

    python3 - <<'EOF'
    from fontTools.ttLib import TTFont
    f = TTFont('aladin-iago-subset.woff2')
    for rec in f['name'].names:
        if rec.nameID in (1, 16): rec.string = 'Iago Brand'
        elif rec.nameID == 4: rec.string = 'Iago Brand Regular'
        elif rec.nameID == 6: rec.string = 'IagoBrand-Regular'
        elif rec.nameID == 3: rec.string = 'IagoBrand-Regular: 4-glyph subset of Aladin Regular (OFL 1.1)'
    f.save('aladin-iago-subset.woff2')
    EOF

Verify exactly 4 glyphs and that no identifying name record says 'Aladin':

    python3 -c "from fontTools.ttLib import TTFont; f = TTFont('aladin-iago-subset.woff2'); print(sorted(chr(c) for c in f.getBestCmap())); print([(r.nameID, r.toUnicode()) for r in f['name'].names if r.nameID in (1,3,4,6,16,17)])"
    # expected: ['I', 'a', 'g', 'o']; nameID 3 keeps its "subset of Aladin
    # Regular" provenance mention (that does not identify the font as
    # 'Aladin'), and every OTHER printed record (1/4/6/16/17) is 'Aladin'-free
