-- Hvorfor en kalender ikke kunne hentes sidst, som en kort kode og ikke en tekst:
-- 'unreachable', 'http:404', 'not_calendar', 'too_much'. Tom, når den kunne.
--
-- Et abonnement er nogen andens server, og før stod det kun i loggen, når den holdt
-- op med at svare. For den, der ser på kalenderen, ligner en adresse, der er holdt op
-- med at virke, en uge uden aftaler.
--
-- Navn, farve og til/fra er der i forvejen, på `calendars`. De manglede kun nogen til
-- at sætte dem.
ALTER TABLE calendar_accounts ADD COLUMN last_error TEXT NOT NULL DEFAULT '';
