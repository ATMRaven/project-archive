-- Migration 001: Add multilingual offline search keywords & bge-m3 embedding vector columns
ALTER TABLE projects ADD COLUMN search_keywords TEXT;
ALTER TABLE projects ADD COLUMN embedding TEXT;
