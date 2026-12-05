#!/bin/bash
set -e

if [ -z "$(git status --porcelain)" ]; then
  echo "No local changes to deploy."
  exit 0
fi

MSG="${*:-Update site ($(date '+%Y-%m-%d %H:%M:%S'))}"

echo "Staging changes..."
git add .

echo "Committing: $MSG"
git commit -m "$MSG"

echo "Pushing to GitHub (main)..."
git push origin main

echo "✅ Pushed to GitHub! Render will auto-deploy shortly."
