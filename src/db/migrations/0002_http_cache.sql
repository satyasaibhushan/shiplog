CREATE TABLE `http_cache` (
	`url` text NOT NULL,
	`credential` text NOT NULL,
	`etag` text NOT NULL,
	`link` text,
	`body` text NOT NULL,
	`updated_at` integer NOT NULL,
	PRIMARY KEY(`url`, `credential`)
);
