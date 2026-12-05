CREATE TABLE `capture_attempts` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`attempted_at` integer NOT NULL,
	`result` text NOT NULL,
	`point_at` integer,
	`accuracy_m` real,
	`error` text,
	`created_at` integer NOT NULL
);
