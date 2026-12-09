import { Resend } from "resend";
import { env } from "../env";

let resend: Resend | null = null;

export const getMailer = () => {
  const apiKey = (env.RESEND_API_KEY || "").trim();
  if (!apiKey) return null;
  if (!resend) resend = new Resend(apiKey);
  return resend;
};

export const getMailFrom = () => (env.RESEND_FROM || "").trim() || "KasirGo+ <no-reply@kasirgoplus.my.id>";
