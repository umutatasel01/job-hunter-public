import { evaluateEligibilityV6 } from "./eligibility_v6_candidate.ts";

function assertEq(actual: unknown, expected: unknown, label: string) {
  if (actual !== expected) {
    throw new Error(`FAIL [${label}]: got=${String(actual)} expected=${String(expected)}`);
  }
}

Deno.test("11 Labeled Ground-Truth Regression Cases", () => {
  const cases: Array<[string, Parameters<typeof evaluateEligibilityV6>[0], string]> = [
    ["Dream Games P&M Career Days 2027 (4th-year)", { title: "Product & Marketing Career Days 2027", department: "Product", location: "Istanbul", descriptionText: "You are invited to Dream Games Career Days! If you are a 4th-year university student, take your first step into mobile gaming.", descriptionAccessible: true }, "INELIGIBLE"],
    ["Dream Games AI & Eng Career Days 2027", { title: "AI & Engineering Career Days 2027", department: "AI & Engineering", location: "Istanbul", descriptionText: "If you are a 4th-year university student, join AI & Engineering Career Days.", descriptionAccessible: true }, "INELIGIBLE"],
    ["Commencis Future Commencer (CS mandatory)", { title: "Future Commencer Summer Internship Program", department: "Software", location: "Istanbul", descriptionText: "We are inviting 3rd- and 4th-year university students majoring in Computer Engineering or a related field.", descriptionAccessible: true }, "INELIGIBLE"],
    ["Vertigo Product Intern (July 2027 grad)", { title: "Product Intern", department: "Product", location: "Istanbul", descriptionText: "We are looking for a Product Intern graduating in July 2027 to join our Istanbul studio full-time.", descriptionAccessible: true }, "INELIGIBLE"],
    ["Vertigo Product Intern (Inaccessible SPA)", { title: "Product Intern", department: "Product", location: "Istanbul", descriptionText: "", descriptionAccessible: false }, "UNCERTAIN"],
    ["Bigger Games Product Intern (Open)", { title: "Product Intern", department: "Product", location: "Istanbul", descriptionText: "We are looking for a curious, analytical, and highly motivated Product Intern to work closely with the Product team.", descriptionAccessible: true }, "LIKELY_ELIGIBLE"],
    ["Bosch Aftermarket Sales Smart Start", { title: "Mobility Aftermarket Workshop Sales Smart Start", department: "Sales", location: "Istanbul", descriptionText: "Part-time student program supporting sales and network development with SAP FI, SD, CRM in Istanbul.", descriptionAccessible: true }, "LIKELY_ELIGIBLE"],
    ["Fall 2027 Start 4th-Year (June 2028 grad)", { title: "Strategy Intern", department: "Strategy", location: "Istanbul", descriptionText: "Fall 2027 start program for 4th-year university students interested in corporate strategy and commercial analytics.", descriptionAccessible: true }, "ELIGIBLE"],
    ["Preferred CS Degree (Not Mandatory)", { title: "Product Analytics Intern", department: "Product", location: "Istanbul", descriptionText: "3rd-year university student (2028). Computer Engineering preferred but Business Administration welcome.", descriptionAccessible: true }, "ELIGIBLE"],
    ["Bank Product Role Preserved", { title: "Akbank Product & Marketing Intern", department: "Product", location: "Istanbul", descriptionText: "3rd-year undergraduate student (2028) passionate about digital banking products and marketing strategy.", descriptionAccessible: true }, "ELIGIBLE"],
    ["Audit Intern Excluded", { title: "Statutory Audit Intern", department: "Audit", location: "Istanbul", descriptionText: "3rd-year undergraduate student (2028) for statutory financial audit team in Istanbul.", descriptionAccessible: true }, "INELIGIBLE"],
  ];

  for (const [label, input, expected] of cases) {
    const res = evaluateEligibilityV6(input);
    assertEq(res.status, expected, label);
  }
});

Deno.test("Edge Cases: 404/429/Timeout (Inaccessible), Empty Description, Large >4MB Response", () => {
  // 404 / 429 / Timeout -> descriptionAccessible = false -> UNCERTAIN + DEADLINE_UNKNOWN
  const r404 = evaluateEligibilityV6({ title: "Product Intern", department: "Product", location: "Istanbul", descriptionText: null, descriptionAccessible: false });
  assertEq(r404.status, "UNCERTAIN", "404/429/timeout fallback");
  assertEq(r404.deadline_status, "DEADLINE_UNKNOWN", "404 deadline_status");

  // Empty description even if accessible=true -> UNCERTAIN
  const rEmpty = evaluateEligibilityV6({ title: "Product Intern", department: "Product", location: "Istanbul", descriptionText: "   ", descriptionAccessible: true });
  assertEq(rEmpty.status, "UNCERTAIN", "empty description fallback");

  // Large payload (>4MB text) handled without crash or hang
  const bigDesc = "We are looking for a 3rd-year university student (2028) for Product Intern in Istanbul. " + "x".repeat(4_200_000);
  const rBig = evaluateEligibilityV6({ title: "Product Intern", department: "Product", location: "Istanbul", descriptionText: bigDesc, descriptionAccessible: true });
  assertEq(rBig.status, "ELIGIBLE", "large >4MB description");
});
