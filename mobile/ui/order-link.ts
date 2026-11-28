import { orderLink } from "../orders/link";
import { icon } from "./components";
import { colors, space, type } from "./theme";

export function orderLinkButton(value: string | null | undefined, name: string) {
  const link = orderLink(value);
  if (!link) return null;
  return UIButton(
    UIText(link.domain).style({ ...type.label, fontSize: 12, color: colors.accent, lineClamp: 1, flexShrink: 1, minWidth: 0 }),
    icon(assetIcon("lucide:arrow-up-right"), colors.accent, 14),
  ).style({
    alignSelf: "flex-start", minHeight: 44, minWidth: 44, maxWidth: 104, flexShrink: 0,
    paddingHorizontal: space.sm, gap: space.xs, backgroundColor: colors.ai, borderRadius: 9,
    $pressed: { backgroundColor: colors.aiStrong },
  }).named(name).onClick(() => openURL(link.url));
}
