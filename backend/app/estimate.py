from collections.abc import Iterable

ESTIMATE_TITLE = "Смета на дополнительные работы"


def money(price: int) -> str:
    return f"{price:,}".replace(",", "\u00a0") + "\u00a0₽"


def work_price(price: int | None) -> str:
    if price is None:
        return "Уточняется"
    return money(price) if price else "Без доплаты"


def estimate_totals(prices: Iterable[int | None]) -> tuple[str | None, str]:
    known = []
    has_unknown = False
    for price in prices:
        if price is None:
            has_unknown = True
        else:
            known.append(price)

    known_amount = money(sum(known))
    subtotal = f"Работы с указанной стоимостью: {known_amount}" if has_unknown and known else None
    total = "уточняется" if has_unknown else known_amount
    return subtotal, f"Итого к доплате: {total}"
