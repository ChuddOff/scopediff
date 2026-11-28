import type { Proposal, ProposalVersion } from "../../shared/types";

export function comparisonBase(proposal: Proposal, version: ProposalVersion, versions: readonly ProposalVersion[], historical: boolean) {
  if (version.proposalId !== proposal.id) return;
  const sameRound = versions.filter((entry) => entry.proposalId === proposal.id);
  const preceding = sameRound.find((entry) => entry.version === version.version - 1);
  if (version.author !== "client") return preceding;

  const published = sameRound.find((entry) => entry.id === proposal.publishedVersionId &&
    entry.author === "freelancer" && entry.version < version.version);
  if (!historical || published?.version === version.version - 1) return published;
  // After another send, the published pointer moves. A customer reply is created directly after the version it answers.
  return preceding?.author === "freelancer" ? preceding : undefined;
}

export function compareVersions(before: ProposalVersion, after: ProposalVersion) {
  const prior = new Map(before.items.map((item) => [item.id, item]));
  const next = new Map(after.items.map((item) => [item.id, item]));
  const added = after.items.filter((item) => !prior.has(item.id));
  const removed = before.items.filter((item) => !next.has(item.id));
  const changed = after.items.flatMap((item) => {
    const previous = prior.get(item.id);
    if (!previous) return [];
    const fields = {
      title: previous.title !== item.title,
      description: previous.description !== item.description,
      price: previous.price !== item.price,
      category: after.author !== "client" && previous.category !== item.category,
    };
    return Object.values(fields).some(Boolean) ? [{ before: previous, after: item, fields }] : [];
  });
  return {
    added, removed, changed,
    deadline: before.deadline !== after.deadline,
    conditions: before.conditions !== after.conditions,
    title: before.title !== after.title,
    comment: (before.comment ?? "") !== (after.comment ?? ""),
  };
}
