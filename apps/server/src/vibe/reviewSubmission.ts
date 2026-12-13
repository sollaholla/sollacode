import { VibeDisciplineGrade, VibeReviewEvidence } from "@t3tools/contracts";

const checks = VibeReviewEvidence.fields.checks.value.fields;
const pieces = VibeReviewEvidence.fields.graphics.schema.fields.pieces.value.fields;

export const reviewChoices = {
  grade: VibeDisciplineGrade.fields.grade.literals.join("|"),
  source: checks.source.literals.join("|"),
  status: checks.status.literals.join("|"),
  kind: pieces.kind.literals.join("|"),
  scale: pieces.views.value.fields.scale.literals.join("|"),
};

export const reviewShape = `{ grades: [{ ${Object.keys(VibeDisciplineGrade.fields).join(", ")} }], summary, evidence: { revision, checks: [{ ${Object.keys(checks).join(", ")} }] } }`;

export const reviewRetry =
  "A review is recorded once. If the tool rejects the format, that submission was not recorded. Correct the fields and resubmit in the same turn. After confirmation, never resubmit. End with AGENT_STOP on its own line.";
