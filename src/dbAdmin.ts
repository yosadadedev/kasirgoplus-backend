import postgres from "postgres";
import { envDb } from "./envDb";

// Separate, small pool for the admin dashboard and its GMV job. However slow an admin query is,
// it can hold at most 2 connections and never takes one from the POS pool in db.ts.
// statement_timeout cuts off any admin query that runs longer than 5 s.
export const adminSql = postgres(envDb.DATABASE_URL, {
  max: 2,
  idle_timeout: 20,
  connect_timeout: 10,
  connection: {
    application_name: "kasirgo-admin",
    statement_timeout: 5000,
  },
});
