-- Removes the made-up sample history (and its calls). Live leads are untouched.
delete from leads where origin = 'seed';
