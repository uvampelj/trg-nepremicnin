"""Turn the raw GURS exports into the static data files the site loads.

    python -m pipeline.build

Reads data/raw/, writes web/data/{deals,details,meta}.json, the parcels and building parts of
every sale to web/data/items/, and status/latest.json.
One output row is one sale. A sale is classified from all the properties it covers,
because ETN only records the price of the sale as a whole.
"""
from __future__ import annotations

import io
import json
import re
import shutil
import unicodedata
import zipfile
from datetime import date, datetime, timezone
from pathlib import Path

import numpy as np
import pandas as pd
from pyproj import Transformer

from pipeline.sources import FIRST_YEAR

RAW = Path("data/raw")
# In December 2026 GURS dropped all sales carried over from its old system (negative ids,
# 2010-2014). These are the same rows from its export of 21 November 2026.
LEGACY = Path("data/archive/legacy_sales.zip")
VALUATION = Path("data/valuation")
OUT = Path("web/data")
ITEMS, ITEMS_ZIP = OUT / "items", OUT / "items.zip"  # the archive travels between jobs as one file
GEO = Path("web/geo")
STATUS = Path("status/latest.json")
MIN_DATE = pd.Timestamp(FIRST_YEAR, 1, 1)

# Property groups. The numbering is the site's stable series id.
FLAT, HOUSE, LAND_BUILD, LAND_FARM, LAND_OTHER, LAND_FOREST = 1, 2, 3, 4, 5, 6
TYPE_LABELS = {
    FLAT: "Stanovanja",
    HOUSE: "Hiše",
    LAND_BUILD: "Stavbna zemljišča",
    LAND_FARM: "Kmetijska zemljišča",
    LAND_OTHER: "Druga zemljišča",
    LAND_FOREST: "Gozdna zemljišča",
}
# VRSTA_ZEMLJISCA -> group. 5 (land under or belonging to a building), 4 and 6 (roads,
# infrastructure) and 10 (barren, water) are not a market for building, farming or forestry.
LAND_GROUP = {1: LAND_BUILD, 2: LAND_BUILD, 3: LAND_BUILD, 7: LAND_FARM, 8: LAND_FARM, 9: LAND_FOREST,
              4: LAND_OTHER, 5: LAND_OTHER, 6: LAND_OTHER, 10: LAND_OTHER}

FARM_LAND = {7, 8, 9}  # farmland and forest, which change what a house sale really is

# VRSTA_DELA_STAVBE: 1 house, 2 flat, 3 parking, 4 garage, 13 farm building,
# 14 technical/auxiliary, 15 other. 5-12 are commercial and make a sale out of scope.
MAIN_PARTS = {1, 2}
COMMERCIAL_PARTS = set(range(5, 13))

# Beyond these the price says more about the sale than about the market, so the sale
# stays in the counts but is left out of price statistics.
PRICE_BOUNDS = {  # EUR/m2, smallest credible area m2
    FLAT: (300, 15000, 12),
    HOUSE: (100, 12000, 25),
    LAND_BUILD: (2, 2500, 30),
    LAND_FARM: (0.1, 80, 30),
    LAND_OTHER: (0.1, 2500, 5),
    LAND_FOREST: (0.05, 30, 30),
}
BIG_LAND_M2 = 3000  # a building sold with this much land is closer to a farm than a house
NO_ENTRY_AGE = 9999  # days, old enough never to count as new
RECENT_FROM = 2020   # the page starts with these sales, older ones load when the year slider asks
# Houses before this year have only the sold area, about 1.5x the useful one, so their
# EUR/m2 would look falsely low. They stay in the counts and in the price statistics.
HOUSE_AREA_FROM = 2014
# TRZNOST_POSLA starts here. Earlier sales are 4 "undefined" only because nobody assessed them.
MARKET_FLAG_FROM = 2015
MARKET_UNDEFINED, MARKET_NOT_ASSESSED = 4, 6
DEGREES = 1e5  # stored coordinates are whole numbers, this one keeps about a metre
# GURS gave every property its current value on this day, so a later sale had it when signed.
# The totals identify that valuation: new buildings move them by far less than a new model does.
MODEL_FROM = "20250513"
MODEL_TOTALS = {"units": 220.4e9, "parcels": 76.6e9}
MODEL_DRIFT = 0.03
PHASE_FINISHED = 7  # follows GRADBENA_FAZA 1-6, which ETN fills only for unfinished buildings

FLAG_NEW, FLAG_PART, FLAG_BUNDLE, FLAG_VAT, FLAG_PARKING, FLAG_NO_PRICE, FLAG_BIG_LAND = 1, 2, 4, 8, 16, 32, 64

REQUIRED = {
    "KPP_POSLI": ["ID_POSLA", "VRSTA_KUPOPRODAJNEGA_POSLA", "DATUM_SKLENITVE_POGODBE", "DATUM_UVELJAVITVE",
                  "POGODBENA_CENA_ODSKODNINA", "VKLJUCENOST_DDV", "VRSTA_AKTA", "TRZNOST_POSLA"],
    "KPP_DELISTAVB": ["ID_POSLA", "SIFRA_KO", "OBCINA", "STEVILKA_STAVBE", "STEVILKA_DELA_STAVBE", "NASELJE",
                      "ULICA", "HISNA_STEVILKA", "DODATEK_HS", "VRSTA_DELA_STAVBE", "LETO_IZGRADNJE_DELA_STAVBE",
                      "STAVBA_JE_DOKONCANA", "GRADBENA_FAZA", "NOVOGRADNJA", "PRODANI_DELEZ_DELA_STAVBE", "UPORABNA_POVRSINA", "POVRSINA_DELA_STAVBE",
                      "PRODANA_POVRSINA_DELA_STAVBE", "PRODANA_POVRSINA", "E_CENTROID", "N_CENTROID"],
    "KPP_ZEMLJISCA": ["ID_POSLA", "SIFRA_KO", "IME_KO", "OBCINA", "PARCELNA_STEVILKA", "VRSTA_ZEMLJISCA",
                      "PRODANI_DELEZ_PARCELE", "POVRSINA_PARCELE", "E_CENTROID", "N_CENTROID"],
}


def raw_years() -> list[int]:
    years = sorted(int(path.stem.split("_")[1]) for path in RAW.glob("kpp_*.zip"))
    return [year for year in years if year >= FIRST_YEAR]


def read_tables(path: Path) -> dict[str, pd.DataFrame]:
    tables = {}
    with zipfile.ZipFile(path) as z:
        for key, columns in REQUIRED.items():
            name = next(n for n in z.namelist() if key in n)
            df = pd.read_csv(io.BytesIO(z.read(name)), encoding="utf-8-sig", dtype=str, keep_default_na=False)
            if missing := set(columns) - set(df.columns):
                raise RuntimeError(f"{name}: GURS changed the structure, missing {sorted(missing)}")
            tables[key] = df[columns]
    return tables


def read_sales() -> tuple[pd.DataFrame, pd.DataFrame, pd.DataFrame]:
    exports = [read_tables(RAW / f"kpp_{year}.zip") for year in raw_years()]
    published = pd.concat([tables["KPP_POSLI"].ID_POSLA for tables in exports])
    legacy = {key: df[~df.ID_POSLA.isin(published)] for key, df in read_tables(LEGACY).items()}
    deals, parts, land = (pd.concat([tables[key] for tables in [*exports, legacy]], ignore_index=True) for key in REQUIRED)
    if deals.ID_POSLA.duplicated().any():
        raise RuntimeError("ID_POSLA is no longer unique across years")
    return deals, parts, land


def fraction(text: pd.Series) -> pd.Series:
    """'41/10000' -> 0.0041. Empty or unreadable shares count as the whole property."""
    pieces = text.str.replace(",", ".", regex=False).str.extract(r"^\s*([\d.]+)\s*(?:/\s*([\d.]+))?\s*$")
    top = pd.to_numeric(pieces[0], errors="coerce")
    bottom = pd.to_numeric(pieces[1], errors="coerce").fillna(1)
    share = (top / bottom).where(lambda s: (s > 0) & (s <= 1))
    return share.fillna(1.0)


def number(text: pd.Series) -> pd.Series:
    return pd.to_numeric(text.str.replace(",", ".", regex=False), errors="coerce")


def read_valuation(parts: pd.DataFrame, land: pd.DataFrame) -> tuple[pd.DataFrame, pd.DataFrame, dict]:
    """The prebuilt lookup, narrowed to the buildings and parcels that were sold."""
    info = json.loads((VALUATION / "valuation.json").read_text(encoding="utf8"))
    units = pd.read_parquet(VALUATION / "units.parquet")
    totals = {"units": units.gv.astype("float64").sum()}
    units = units.merge(parts[["ko", "building"]].drop_duplicates(), on=["ko", "building"])
    parcels = pd.read_parquet(VALUATION / "parcels.parquet")
    totals["parcels"] = parcels.gv.astype("float64").sum()
    same_model = all(abs(totals[key] / MODEL_TOTALS[key] - 1) < MODEL_DRIFT for key in totals)
    info["modelFrom"] = MODEL_FROM if same_model else ""
    if not same_model:
        # Until MODEL_FROM is updated by hand, the site stops saying that a value held at the sale.
        print(f"::warning::GURS je očitno uvedel nove modele vrednotenja ({totals}), posodobite MODEL_FROM v pipeline/build.py.")
    parcels = parcels.merge(land[["ko", "parcel"]].drop_duplicates(), on=["ko", "parcel"])
    return units, parcels, info


def plain(text: str) -> str:
    return "".join(c for c in unicodedata.normalize("NFD", text.upper()) if not unicodedata.combining(c))


def readable(name: str) -> str:
    """Cadastral names come in capitals: 'SVETI JURIJ PRI GROBELNEM' -> 'Sveti Jurij pri Grobelnem'."""
    small = {"pri", "na", "v", "ob", "nad", "pod", "in", "pred", "za", "do", "k", "s", "z"}
    roman = {"i", "ii", "iii", "iv"}

    def word(w: str, at: int) -> str:
        if w in roman:
            return w.upper()
        return w if at and w in small else "-".join(p.capitalize() for p in w.split("-"))

    return " ".join(word(w, at) for at, w in enumerate(name.lower().split()))


def region_lookup() -> tuple[dict[int, str], dict[int, str], dict[str, int]]:
    def load(name: str) -> dict[int, str]:
        features = json.loads((GEO / name).read_text(encoding="utf8"))["features"]
        return {f["properties"]["id"]: f["properties"]["name"] for f in features}

    municipalities = load("obcine.geojson")
    cadastral = {code: readable(name) for code, name in load("ko.geojson").items()}
    by_name = {plain(name): code for code, name in municipalities.items()}
    # ETN uses the short names; RPE adds the bilingual form.
    for code, name in municipalities.items():
        by_name[plain(re.split(r"[/-]", name)[0]).strip()] = code
    return municipalities, cadastral, by_name


def classify(deals: pd.DataFrame, parts: pd.DataFrame, land: pd.DataFrame) -> pd.DataFrame:
    """One row per sale with its group, area, location and flags."""
    parts["main"] = parts.part_type.isin(MAIN_PARTS)
    parts["area"] = parts.useful_area.where(parts.useful_area > 0) * parts.share
    parts["whole_area"] = parts.floor_area * parts.share

    # Only rows that carry the sale's identity are needed from here: main parts first.
    main = parts[parts.main].sort_values(["deal", "useful_area"], ascending=[True, False])
    agg = main.groupby("deal").agg(
        area=("area", lambda s: s.sum(min_count=len(s))),
        whole_area=("whole_area", lambda s: s.sum(min_count=len(s))),
        main_parts=("area", "size"),
        buildings=("building", "nunique"),
        flats=("part_type", lambda s: int((s == 2).sum())),
        houses=("part_type", lambda s: int((s == 1).sum())),
        min_share=("share", "min"),
        built=("built", "first"),
        new=("new", "max"),
        phase=("phase", "first"),
    )
    first = main.drop_duplicates("deal").set_index("deal")
    agg = agg.join(first[["e", "n", "ko", "municipality", "settlement", "street", "house_no", "construction", "building_type",
                          "building", "unit"]])

    has_commercial = parts[parts.part_type.isin(COMMERCIAL_PARTS)].deal.unique()
    has_parking = parts[parts.part_type.isin({3, 4})].deal.unique()
    land_with_building = land.groupby("deal").area.sum()
    farm_with_building = land[land.land_type.isin(FARM_LAND)].groupby("deal").area.sum()

    buildings = agg[~agg.index.isin(has_commercial)].copy()
    buildings["group"] = np.where(buildings.houses >= buildings.flats, HOUSE, FLAT)
    buildings["parking"] = buildings.index.isin(has_parking)
    buildings["land_area"] = land_with_building.reindex(buildings.index).fillna(0)
    buildings["farm_area"] = farm_with_building.reindex(buildings.index).fillna(0)
    buildings["bundle"] = (buildings.buildings > 1) | ((buildings.flats > 0) & (buildings.main_parts > 1))
    buildings["big_land"] = buildings.land_area >= BIG_LAND_M2

    # Land-only sales take the group holding most of the area. Where areas are missing, as often
    # in 2010, the group with more parcels wins, so the result never depends on row order.
    only_land = land[~land.deal.isin(parts.deal)].copy()
    only_land = only_land[only_land.land_type.isin(LAND_GROUP)]
    only_land["group"] = only_land.land_type.map(LAND_GROUP)
    by_group = only_land.groupby(["deal", "group"]).area.agg(group_area="sum", plots="size").reset_index()
    dominant = by_group.sort_values(["group_area", "plots", "group"]).drop_duplicates("deal", keep="last").set_index("deal")
    biggest = only_land.sort_values(["area", "ko", "parcel"]).drop_duplicates("deal", keep="last").set_index("deal")
    plots = only_land.groupby("deal").agg(area=("area", "sum"), min_share=("share", "min"))
    plots["group"] = dominant.group
    plots = plots.join(biggest[["e", "n", "ko", "municipality", "parcel"]])
    # 2010 often lacks parcel areas, and a sum over only some parcels would inflate EUR/m2.
    plots.loc[plots.index.isin(only_land[only_land.area <= 0].deal), "area"] = np.nan
    plots["land_area"] = plots.area
    # A sale split evenly across farmland and forest has no single EUR/m2 worth reporting.
    plots["bundle"] = dominant.group_area / plots.area < 0.8
    plots["parking"] = False

    sales = pd.concat([buildings, plots])
    return deals.set_index("deal").join(sales, how="inner")


def drop_repeats(sales: pd.DataFrame, parts: pd.DataFrame, land: pd.DataFrame) -> pd.DataFrame:
    """One sale can be reported twice under two ids, a quarter of all rows in 2010-13.

    The copies differ in detail, say a house with its garage against the house alone, so they
    are matched on the main property, date and price, and the fullest one stays. Sold shares are
    left alone, because two co-owners can each sell a half on the same day for the same price.
    """
    rows = parts.groupby("deal").size().add(land.groupby("deal").size(), fill_value=0)
    place = sales.ko.astype(str) + "/" + sales.building.fillna(0).astype(int).astype(str) + "/" \
        + sales.unit.fillna(0).astype(int).astype(str) + "/" + sales.parcel.fillna("")
    candidates = sales.assign(place=place, rows=rows.reindex(sales.index).fillna(0))
    candidates = candidates[(candidates.min_share >= 0.999) & (candidates.price > 0)]
    fullest_first = candidates.sort_values(["rows", "entered"], ascending=[False, True])
    repeats = fullest_first[fullest_first.duplicated(["place", "date", "price"])].index
    print("repeated sales removed:", sales.loc[repeats].groupby(sales.date.dt.year).size().to_dict())
    return sales.drop(repeats)


def add_values(sales: pd.DataFrame, parts: pd.DataFrame, land: pd.DataFrame, units: pd.DataFrame,
               parcels: pd.DataFrame) -> tuple[pd.DataFrame, pd.DataFrame, pd.DataFrame]:
    """Sum the generalised value of everything in the sale, only when all of it matched.

    Also returns the building parts and parcels behind the sums, each with its own value.
    """
    in_scope = parts[parts.deal.isin(sales.index)].merge(units, on=["ko", "building", "unit"], how="left", suffixes=("", "_ev"))
    in_scope["value"] = in_scope.gv * in_scope.share
    plots = land[land.deal.isin(sales.index)].merge(parcels, on=["ko", "parcel"], how="left")
    plots["value"] = plots.gv * plots.share
    rows = pd.concat([in_scope[["deal", "value"]], plots[["deal", "value"]]])
    sales["gv"] = rows.groupby("deal").value.sum(min_count=1)
    sales.loc[rows[rows.value.isna()].deal.unique(), "gv"] = np.nan
    # ETN has one price per sale, so the land's share of the value is the only way to split it.
    sales["land_gv"] = plots.groupby("deal").value.sum().reindex(sales.index).fillna(0).where(sales.gv.notna())

    extra = in_scope.sort_values("main", ascending=False).drop_duplicates("deal").set_index("deal")
    sales["construction"] = extra.construction.reindex(sales.index)
    sales["building_type"] = extra.building_type.reindex(sales.index)
    return sales, in_scope, plots


TO_WGS84 = Transformer.from_crs("EPSG:3794", "EPSG:4326", always_xy=True)


def degrees(e: pd.Series, n: pd.Series) -> tuple[np.ndarray, np.ndarray]:
    lon, lat = TO_WGS84.transform(e.to_numpy(), n.to_numpy())
    inside = (lon > 13.3) & (lon < 16.7) & (lat > 45.3) & (lat < 47.0)
    return np.where(inside, lon, np.nan), np.where(inside, lat, np.nan)


def write_items(sales: pd.DataFrame, parts: pd.DataFrame, plots: pd.DataFrame) -> None:
    """What each sale covers, one file per cadastral community of the sale.

    A page needs this only for the sale someone opens, so it must not weigh on the first visit.
    Rows: part  [ko, building, unit, type, area, share, value, x, y]
          parcel [ko, number, type, area, share, value, x, y]
    Here ko is 0 when it is the file's own, and the area is that of the whole part or parcel.
    """
    home = sales.ko.fillna(0).astype(int)

    def rows(table: pd.DataFrame, columns: list[str], area: pd.Series) -> dict[str, list]:
        lon, lat = degrees(table.e, table.n)
        place = table.ko.astype(int)
        lists = zip(
            table.deal, place.where(place != table.deal.map(home), 0).tolist(), *(table[c].tolist() for c in columns),
            rounded(area, 1), rounded(table.share, 6), rounded(table.value),
            rounded(pd.Series(lon) * DEGREES), rounded(pd.Series(lat) * DEGREES),
        )
        by_deal: dict[str, list] = {}
        for deal, *row in lists:
            by_deal.setdefault(deal, []).append(row)
        return by_deal

    # The main part leads, then the order the sale was reported in.
    parts = parts.sort_values(["deal", "main"], ascending=[True, False], kind="stable")
    buildings = rows(parts, ["building", "unit", "part_type"], parts.useful_area.fillna(parts.floor_area))
    land = rows(plots, ["parcel", "land_type"], plots.parcel_area)

    shutil.rmtree(ITEMS, ignore_errors=True)
    ITEMS.mkdir(parents=True)
    with zipfile.ZipFile(ITEMS_ZIP, "w", zipfile.ZIP_DEFLATED) as archive:
        for ko, deals in home.groupby(home).groups.items():
            content = json.dumps({deal: [buildings.get(deal, []), land.get(deal, [])] for deal in deals},
                                 separators=(",", ":"), ensure_ascii=False)
            (ITEMS / f"{ko}.json").write_text(content, encoding="utf8")
            archive.writestr(f"{ko}.json", content)


def main() -> None:
    municipalities, cadastral, municipality_by_name = region_lookup()

    deals, parts, land = read_sales()
    deals = pd.DataFrame({
        "deal": deals.ID_POSLA,
        "kind": pd.to_numeric(deals.VRSTA_KUPOPRODAJNEGA_POSLA, errors="coerce").fillna(0).astype(int),
        "date": pd.to_datetime(deals.DATUM_SKLENITVE_POGODBE, format="%d.%m.%Y", errors="coerce"),
        "entered": pd.to_datetime(deals.DATUM_UVELJAVITVE, format="%d.%m.%Y", errors="coerce"),
        "price": number(deals.POGODBENA_CENA_ODSKODNINA),
        "vat": deals.VKLJUCENOST_DDV == "1",
        "act": deals.VRSTA_AKTA,
        "market": pd.to_numeric(deals.TRZNOST_POSLA, errors="coerce").fillna(4).astype(int),
    })
    deals.loc[(deals.date.dt.year < MARKET_FLAG_FROM) & (deals.market == MARKET_UNDEFINED), "market"] = MARKET_NOT_ASSESSED
    total_rows = len(deals)
    deals = deals[deals.date >= MIN_DATE]

    parts = pd.DataFrame({
        "deal": parts.ID_POSLA,
        "ko": pd.to_numeric(parts.SIFRA_KO, errors="coerce").fillna(0).astype(np.int32),
        "municipality": parts.OBCINA,
        "building": pd.to_numeric(parts.STEVILKA_STAVBE, errors="coerce").fillna(0).astype(np.int64),
        "unit": pd.to_numeric(parts.STEVILKA_DELA_STAVBE, errors="coerce").fillna(0).astype(np.int64),
        "settlement": parts.NASELJE,
        "street": parts.ULICA,
        "house_no": parts.HISNA_STEVILKA + parts.DODATEK_HS,
        "part_type": pd.to_numeric(parts.VRSTA_DELA_STAVBE, errors="coerce").fillna(0).astype(int),
        "built": pd.to_numeric(parts.LETO_IZGRADNJE_DELA_STAVBE, errors="coerce"),
        "new": parts.NOVOGRADNJA == "1",
        "phase": number(parts.GRADBENA_FAZA).mask(parts.STAVBA_JE_DOKONCANA == "1", PHASE_FINISHED).fillna(0).astype(int),
        "share": fraction(parts.PRODANI_DELEZ_DELA_STAVBE),
        # New flats missing from the cadastre have no useful area yet, only the contract's.
        "useful_area": number(parts.UPORABNA_POVRSINA).where(lambda a: a > 0)
        .fillna(number(parts.PRODANA_POVRSINA_DELA_STAVBE).where(lambda a: a > 0))
        .fillna(number(parts.PRODANA_POVRSINA).where(lambda a: a > 0)),
        "floor_area": number(parts.POVRSINA_DELA_STAVBE).where(lambda a: a > 0),
        "e": number(parts.E_CENTROID),
        "n": number(parts.N_CENTROID),
    }).drop_duplicates(["deal", "ko", "building", "unit"])
    parts = parts[parts.deal.isin(deals.deal)]

    land = pd.DataFrame({
        "deal": land.ID_POSLA,
        "ko": pd.to_numeric(land.SIFRA_KO, errors="coerce").fillna(0).astype(np.int32),
        "municipality": land.OBCINA,
        "parcel": land.PARCELNA_STEVILKA.str.strip(),   # *141 and 141 are two different parcels
        "land_type": pd.to_numeric(land.VRSTA_ZEMLJISCA, errors="coerce").fillna(0).astype(int),
        "share": fraction(land.PRODANI_DELEZ_PARCELE),
        "parcel_area": number(land.POVRSINA_PARCELE),
        "e": number(land.E_CENTROID),
        "n": number(land.N_CENTROID),
    }).drop_duplicates(["deal", "ko", "parcel"])
    land = land[land.deal.isin(deals.deal)]
    land["area"] = land.parcel_area.fillna(0) * land.share

    units, parcels, valuation = read_valuation(parts, land)
    parts = parts.merge(units[["ko", "building", "unit", "construction", "building_type"]], on=["ko", "building", "unit"], how="left")

    sales = drop_repeats(classify(deals, parts, land), parts, land)
    sales, sold_parts, sold_plots = add_values(sales, parts, land, units, parcels)
    sales["lon"], sales["lat"] = degrees(sales.e, sales.n)

    # Municipality: ETN name, else the most common one in the same cadastral community.
    sales["muni"] = sales.municipality.fillna("").map(lambda s: municipality_by_name.get(plain(s).strip(), 0))
    known = sales[sales.muni > 0]
    usual = known.groupby("ko").muni.agg(lambda s: s.mode().iat[0])
    missing = sales.muni == 0
    sales.loc[missing, "muni"] = sales.loc[missing, "ko"].map(usual).fillna(0)
    sales["muni"] = sales.muni.astype(int)

    # Price per m2, gated on plausibility per group.
    sales["per_m2"] = sales.price / sales.area
    low = sales.group.map(lambda g: PRICE_BOUNDS[g][0])
    high = sales.group.map(lambda g: PRICE_BOUNDS[g][1])
    smallest = sales.group.map(lambda g: PRICE_BOUNDS[g][2])
    priced = sales.per_m2.between(low, high) & (sales.area >= smallest) \
        & ~((sales.group == HOUSE) & (sales.date.dt.year < HOUSE_AREA_FROM))

    bits = (
        sales.new.eq(True).astype(int) * FLAG_NEW
        + (sales.min_share < 0.999).astype(int) * FLAG_PART
        + sales.bundle.eq(True).astype(int) * FLAG_BUNDLE
        + sales.vat.astype(int) * FLAG_VAT
        + sales.parking.eq(True).astype(int) * FLAG_PARKING
        + (~priced).astype(int) * FLAG_NO_PRICE
        + sales.big_land.eq(True).astype(int) * FLAG_BIG_LAND
    )
    built = sales.built.where(sales.built.between(1500, date.today().year + 3)).fillna(0).astype(int)

    sales = sales.assign(bits=bits, built=built).sort_values(["group", "muni", "date"])
    write_items(sales, sold_parts, sold_plots)
    write_outputs(sales, municipalities, cadastral, valuation, total_rows)


def rounded(values: pd.Series, digits: int = 0) -> list:
    """JSON-friendly column: 0 stands for missing, floats keep only the digits they need."""
    out = values.fillna(0).round(digits)
    return out.astype(int).tolist() if digits == 0 else [int(v) if v == int(v) else v for v in out.tolist()]


def write_sales(sales, month, entry_age, suffix) -> None:
    """One pair of files: the columns every chart needs and the details a single sale shows."""
    columns = {
        "t": sales.group.astype(int).tolist(),
        "m": month.astype(int).tolist(),
        "x": rounded(sales.lon * DEGREES),
        "y": rounded(sales.lat * DEGREES),
        "p": rounded(sales.price),
        "a": rounded(sales.area, 1),
        "g": rounded(sales.gv),
        "o": sales.muni.tolist(),
        "k": sales.ko.fillna(0).astype(int).tolist(),
        "f": sales.bits.astype(int).tolist(),
        "v": sales.kind.tolist(),
        "r": sales.market.tolist(),
        "b": sales.built.tolist(),
        "c": sales.construction.fillna(0).astype(int).tolist(),
        "s": sales.building_type.fillna(0).astype(int).tolist(),
        "l": rounded(sales.land_area),
        "d": rounded(sales.whole_area, 1),
        "h": rounded(sales.land_gv),
        "u": entry_age.tolist(),
        "z": sales.phase.fillna(0).astype(int).tolist(),
    }
    (OUT / f"deals{suffix}.json").write_text(json.dumps({"n": len(sales), "degrees": DEGREES, "cols": columns}, separators=(",", ":")), encoding="utf8")

    addresses = (sales.street.where(sales.street.fillna("") != "", sales.settlement).fillna("") + " " + sales.house_no.fillna("")).str.strip()
    place = sales.settlement.fillna("")
    dictionary = sorted(set(addresses) | set(place))
    index = {text: i for i, text in enumerate(dictionary)}
    details = {
        "dict": dictionary,
        "address": [index[a] for a in addresses],
        "place": [index[p] for p in place],
        "day": sales.date.dt.day.astype(int).tolist(),
        "id": sales.index.astype(int).tolist(),
        "farm": rounded(sales.farm_area),
    }
    (OUT / f"details{suffix}.json").write_text(json.dumps(details, separators=(",", ":"), ensure_ascii=False), encoding="utf8")


def write_outputs(sales, municipalities, cadastral, valuation, total_rows) -> None:
    OUT.mkdir(parents=True, exist_ok=True)
    month = (sales.date.dt.year - FIRST_YEAR) * 12 + sales.date.dt.month - 1
    # Exports lag and sales arrive in monthly batches, so "new" counts back from the newest
    # entry. Counted from today, a week would almost always be empty.
    last_entry = sales.entered[sales.entered <= pd.Timestamp.today()].max()
    entry_age = (last_entry - sales.entered).dt.days.clip(lower=0).fillna(NO_ENTRY_AGE).astype(int)

    recent = sales.date.dt.year >= RECENT_FROM
    write_sales(sales[recent], month[recent], entry_age[recent], "")
    write_sales(sales[~recent], month[~recent], entry_age[~recent], "-old")

    sources = {}
    for year in raw_years():
        marker = RAW / f"kpp_{year}.json"
        with zipfile.ZipFile(RAW / f"kpp_{year}.zip") as z:
            stamp = re.search(r"(\d{8})\.csv$", z.namelist()[0]).group(1)
        name = f"ETN_SLO_{year}_KPP_{stamp}.zip"
        sources[str(year)] = json.loads(marker.read_text()) if marker.exists() else {"name": name, "date": stamp}
    sources["valuation"] = {"name": valuation["name"], "date": valuation["date"]}

    last_month = int(month.max())
    summary = {
        "generated": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "etnDate": max(v["date"] for k, v in sources.items() if k != "valuation"),
        "evDate": sources["valuation"]["date"],
        "lastEntry": last_entry.strftime("%Y%m%d"),
        "firstYear": FIRST_YEAR,
        "lastMonth": last_month,
        "sales": len(sales),
        "salesWithValue": int(sales.gv.notna().sum()),
        "salesWithoutCoordinates": int(sales.lon.isna().sum()),
        "rowsInEtn": total_rows,
    }
    meta = dict(summary)
    meta["houseAreaFrom"] = HOUSE_AREA_FROM
    meta["recentFrom"] = RECENT_FROM
    meta["modelFrom"] = valuation["modelFrom"]
    meta["types"] = {str(k): v for k, v in TYPE_LABELS.items()}
    meta["municipalities"] = {str(k): v for k, v in municipalities.items()}
    meta["cadastral"] = {str(k): v for k, v in cadastral.items()}
    # A cadastral community can cross a border, so it belongs where most of its sales are.
    placed = sales[(sales.muni > 0) & (sales.ko > 0)]
    home = placed.groupby("ko").muni.agg(lambda s: s.mode().iat[0])
    meta["cadastralMunicipality"] = {str(int(k)): int(v) for k, v in home.items()}
    meta["construction"] = valuation["names"]["construction"]
    meta["buildingTypes"] = valuation["names"]["buildingTypes"]
    (OUT / "meta.json").write_text(json.dumps(meta, separators=(",", ":"), ensure_ascii=False), encoding="utf8")

    previous = json.loads(STATUS.read_text(encoding="utf8")) if STATUS.exists() else None
    if previous and len(sales) < 0.95 * previous["summary"]["sales"]:
        raise RuntimeError(f"Sales dropped from {previous['summary']['sales']} to {len(sales)}, refusing to publish")
    # A year emptied at the source can hide inside the total.
    by_year = {str(year): int(n) for year, n in sales.groupby(sales.date.dt.year).size().items()}
    for year, before in (previous or {}).get("salesByYear", {}).items():
        if by_year.get(year, 0) < 0.95 * before:
            raise RuntimeError(f"Sales of {year} dropped from {before} to {by_year.get(year, 0)}, refusing to publish")
    STATUS.parent.mkdir(exist_ok=True)
    STATUS.write_text(json.dumps({"summary": summary, "salesByYear": by_year, "sources": sources}, indent=1, ensure_ascii=False) + "\n", encoding="utf8")
    print(json.dumps(summary, indent=1))
    for path in sorted([*OUT.glob("*.json"), ITEMS_ZIP]):
        print(path.name, f"{path.stat().st_size / 1e6:.1f} MB")


if __name__ == "__main__":
    main()
