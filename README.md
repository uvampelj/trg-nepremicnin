# Kataster cen

Interaktivni zemljevid prodanih stanovanj, hiš in zemljišč v Sloveniji od leta 2010.

**Stran:** https://uvampelj.github.io/trg-nepremicnin/

- €/m², cena, promet in rast po občinah in katastrskih občinah
- toplotna karta cen, območja in posamezni posli
- ob kliku na posel obrisi prodanih parcel in stavb z vrednostjo GURS, skupno in po delih
- meje in številke parcel ter štiri podlage: karta, ortofoto, topografska karta in relief
- trendi po četrtletjih, medletna rast, posli po tipih
- razmerje med pogodbeno ceno in posplošeno vrednostjo GURS, pri posameznem poslu tudi odstopanje od običajnega razmerja za isto vrsto, leto in občino
- filtri po tipu, letu, vrsti posla, tržnosti, novogradnji, gradbeni fazi ob prodaji, letu gradnje, konstrukciji, površini, zemljišču in ceni
- pri hišah velikost zemljišča, ocena €/m² brez zemljišča in primerjava s podobnimi hišami v isti katastrski občini
- povezava vsebuje izbrane filtre, zato jo lahko delite; izbor prenesete kot CSV

Stran je neodvisen prikaz odprtih podatkov in ni uradna storitev GURS. Ni cenitev.

## Kako se osvežuje

GURS izvoze objavi enkrat tedensko. Osveževanje je razdeljeno na dva posla:

- [`refresh.yml`](.github/workflows/refresh.yml) vsak dan ob 6.20 UTC primerja objavljene izvoze s [`status/latest.json`](status/latest.json). Če ni novih podatkov, se konča. Če so, prenese posle ETN, zgradi podatke, zapiše novo stanje v repozitorij in objavi stran.
- [`valuation.yml`](.github/workflows/valuation.yml) vsak ponedeljek ob 3.40 UTC prenese evidenco vrednotenja po občinah (212 datotek, skupaj približno 1 GB), jo skrči v tabelo vrednosti in jo objavi kot izdajo [`valuation`](https://github.com/uvampelj/trg-nepremicnin/releases/tag/valuation).

Posli se osvežujejo neodvisno od vrednosti: če prenos vrednosti spodleti, stran še naprej uporablja zadnjo uspešno tabelo.

Če GURS spremeni strukturo datotek ali število poslov nenadoma pade za več kot 5 %, se gradnja ustavi, prejšnja različica strani pa ostane objavljena. GitHub o neuspešnem zagonu pošlje e-pošto.

Ročni zagon: **Actions → Osveži podatke → Run workflow**.

### Osveževanje z lastnikovega računalnika

Od novembra 2026 GURS zavrača zahteve s strežnikov GitHub (HTTP 403), iz Slovenije pa deluje. Zato podatke vsak dan prenese in zgradi lastnikov računalnik:

- [`scripts/refresh-local.ps1`](scripts/refresh-local.ps1) teče iz Razporejevalnika opravil v lastni kopiji repozitorija (`%USERPROFILE%\kataster-cen\repo`). Ko GURS objavi nove posle, jih prenese, zgradi podatke, jih naloži v izdajo [`site-data`](https://github.com/uvampelj/trg-nepremicnin/releases/tag/site-data), zapiše novo stanje v repozitorij in zažene `refresh.yml`. Enkrat mesečno obnovi tudi tabelo vrednosti.
- `refresh.yml` ob nedosegljivem GURS ne gradi sam, ampak objavi novejše od podatkov v `site-data` in podatkov na strani.
- Namestitev: `powershell -ExecutionPolicy Bypass -File scripts\install-local-refresh.ps1`. Dnevniki so v `%USERPROFILE%\kataster-cen\logs`.

Skripta ob vsakem stiku z GURS v `site-data` zapiše datum (`checked.json`). Če je zadnji stik starejši od 21 dni, `refresh.yml` to javi kot napako.

GURS decembra 2026 ni več objavil 112.144 poslov iz starega sistema (negativne številke, 2010–2014). Shranjeni so v izdaji [`etn-archive`](https://github.com/uvampelj/trg-nepremicnin/releases/tag/etn-archive), iz izvoza z dne 21. 11. 2026, gradnja pa jih doda, če jih v novem izvozu ni.

Izdaja [`valuation-2025`](https://github.com/uvampelj/trg-nepremicnin/releases/tag/valuation-2025) hrani tabelo vrednosti po modelih, ki jih je GURS pripisal 13. 5. 2025. GURS objavlja le trenutne vrednosti, zato je to po uvedbi novih modelov edini vir za vrednost ob prodaji v letih 2025 in 2026. Ko se vrednosti zamenjajo, gradnja izpiše opozorilo, v `pipeline/build.py` pa je treba posodobiti `MODEL_FROM` in `MODEL_TOTALS`.

## Lokalni zagon

```bash
pip install -r pipeline/requirements.txt
gh release download valuation --dir data/valuation
gh release download etn-archive --dir data/archive
python -m pipeline.download
python -m pipeline.build
python -m http.server 8791 --directory web
```

Meje območij v `web/geo` so v repozitoriju in se redko spreminjajo. Obnovite jih s `python -m pipeline.boundaries` (potrebuje Node).

## Struktura

| Pot | Vsebina |
|---|---|
| `pipeline/sources.py` | dostop do javnega API-ja JGP |
| `pipeline/check.py` | preveri, ali so na voljo novi podatki |
| `pipeline/download.py` | prenos poslov ETN v `data/raw` |
| `pipeline/valuation.py` | tabela vrednosti iz občinskih izvozov evidence vrednotenja |
| `pipeline/build.py` | razvrstitev poslov, povezava z evidenco vrednotenja, izhod v `web/data` |
| `web/` | statična stran (MapLibre, brez gradnje) |
| `web/js/cadastre.js` | podlage, meje parcel in obrisi, ki jih brskalnik bere neposredno iz storitev GURS |
| `web/data/items/` | parcele in deli stavb v vsakem poslu, ena datoteka na katastrsko občino |

Metodologija je opisana na strani, pod gumbom **Metodologija**.

## Viri in licenca podatkov

Geodetska uprava Republike Slovenije: Evidenca trga nepremičnin (kupoprodajni posli), Evidenca vrednotenja, Register prostorskih enot, Kataster nepremičnin. Datum stanja je objavljen na strani in v `status/latest.json`. Podatki so na voljo pod licenco [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/deed.sl).

Podlaga zemljevida: © OpenStreetMap, OpenMapTiles, OpenFreeMap. Ortofoto, topografska karta, relief, meje parcel in obrisi stavb: © Geodetska uprava RS, neposredno iz javnih storitev WMS in WFS na `ipi.eprostor.gov.si`.
