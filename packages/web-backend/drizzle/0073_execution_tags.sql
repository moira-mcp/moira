ALTER TABLE workflowExecution ADD COLUMN tags TEXT NOT NULL DEFAULT '[]';--> statement-breakpoint
ALTER TABLE workflowExecution ADD COLUMN tagsChangeId TEXT;
