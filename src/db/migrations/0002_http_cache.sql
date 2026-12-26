CREATE TABLE `http_cache` (
	`url` text PRIMARY KEY NOT NULL,
	`etag` text NOT NULL,
	`link` text,
	`body` text NOT NULL,
	`updated_at` integer NOT NULL
);
