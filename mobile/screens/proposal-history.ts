import type { ID, ProposalVersion } from "../../shared/types";
import { api } from "../api/client";
import { observeOrder } from "../api/realtime";
import { formatDate, proposalStatus, recentRounds } from "../proposals/model";
import { resource } from "../ui/async";
import { arrow, cardStyle, hint, page, pageBody, pageTitle } from "../ui/components";
import { comparisonDocument } from "../ui/proposal-document";
import { colors, space, type } from "../ui/theme";

export function versionHistory(orderId: ID, openVersion: (proposalId: ID, versionId: ID) => void) {
  const history = resource(async () => {
    const order = await api.getOrder(orderId);
    observeOrder(order);
    const { proposals } = order;
    return Promise.all(recentRounds(proposals).map((proposal) => api.getProposal(proposal.id)));
  });
  return history.bind(page("proposal-history", pageBody(
    pageTitle("История версий"),
    history.view((rounds) => rounds.map(({ proposal, versions }, index) => {
      const round = rounds.length - index;
      return UIColumn(
        rounds.length > 1 ? UIText(`Раунд ${round} · ${proposalStatus[proposal.status]}`).style(type.label) : null,
        [...versions].reverse().map((version) => UIButton(
          UIColumn(
            UIText(`Версия ${version.version}${version.id === proposal.currentVersionId ? " · последняя в раунде" : ""}`).style(type.card),
            hint(`${version.author === "client" ? "Заказчик" : "Исполнитель"} · ${formatDate(version.createdAt)}`),
          ).style({ flex: 1, minWidth: 0, gap: space.xs }),
          arrow(),
        ).style({ ...cardStyle, padding: space.lg, gap: space.md, $pressed: { backgroundColor: colors.ai } })
          .named(index === 0 ? `history-version-${version.version}` : `history-round-${round}-version-${version.version}`)
          .onClick(() => openVersion(proposal.id, version.id))),
      ).style({ gap: space.sm });
    }), space.md),
  ), { onBack: () => Router.pop() }), true, { orderId });
}

export function comparisonScreen(before: ProposalVersion, after: ProposalVersion) {
  return page("proposal-diff", pageBody(
    UIColumn(pageTitle("Сравнение версий"), hint(`Версия ${before.version} → версия ${after.version}`)).style({ gap: space.xs }),
    comparisonDocument(before, after, true),
  ), { onBack: () => Router.pop() });
}
