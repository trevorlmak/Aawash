/** Generates the plain-text rental agreement shown to both parties. */
function agreementText({ booking, room, tenant, owner }) {
  const rent = Number(room.price) || 0;
  const deposit = Number(room.deposit) || 0;
  const fullName = (u) => (u ? `${u.firstName} ${u.lastName}` : "—");

  return [
    "AAWASH RENTAL AGREEMENT",
    `Reference: ${booking._id}`,
    `Generated: ${new Date().toLocaleDateString("en-GB")}`,
    "",
    "1. PARTIES",
    `Landlord: ${fullName(owner)} (${owner?.email || ""})`,
    `Tenant: ${fullName(tenant)} (${tenant?.email || ""})`,
    "",
    "2. PROPERTY",
    `Title: ${room.title}`,
    `Location: ${room.locationName}${room.address ? `, ${room.address}` : ""}`,
    `Type: ${room.category} · ${room.bedrooms || 1} bedroom(s) · ${room.furnished || "unfurnished"}`,
    "",
    "3. FINANCIAL TERMS",
    `Monthly rent: Rs. ${rent.toLocaleString()}`,
    `Security deposit: Rs. ${deposit.toLocaleString()} (refundable subject to property condition)`,
    "",
    "4. TERMS",
    "- The tenant shall use the property solely for residential purposes and keep it in good condition.",
    "- Rent is payable monthly in advance. The security deposit is held by the landlord until move-out.",
    "- Either party may terminate this arrangement with one month's written notice, unless otherwise agreed.",
    `- House rules: ${room.houseRules || "No smoking indoors; no unauthorized subletting; quiet hours after 10 PM."}`,
    "",
    "5. ACKNOWLEDGEMENT",
    "By signing below, both parties confirm they have reviewed and agree to the details above.",
    "Note: This is an in-app record of agreement between the parties, not a certified digital signature.",
  ].join("\n");
}

module.exports = { agreementText };
