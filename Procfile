web: cd backend && python validate_data.py && gunicorn --bind 0.0.0.0:${PORT:-5001} --workers 1 --threads 4 app:app
