// The opening line an agent sends on WhatsApp. It lived inside the dialler, which meant a chat
// started from the leads table went out empty; the words are built once here so both places say
// the same thing, mentioning the lead's own site or its absence and the offer the lead is tagged
// with.
import { offerFor } from './lead-solutions.mjs';

export const whatsAppOpeningMessage = (lead, agentName = '') => {
  const firstName = String(lead?.name || '').split(' ')[0] || 'there';
  const company = String(lead?.company || '').trim();
  const offer = offerFor(lead).plural;
  const pitch = lead?.website
    ? `I had a quick look at ${company}'s website and have two ideas that could bring in more enquiries — is now a good time for two minutes?`
    : `I noticed ${company} doesn't have a website yet. We build ${offer} for businesses in ${lead?.region || lead?.country || 'your area'} — can I send you two examples?`;
  const from = String(agentName || '').trim() || 'the team';
  return `Hi ${firstName}, this is ${from} from Concept IT Solutions. ${pitch}`;
};
