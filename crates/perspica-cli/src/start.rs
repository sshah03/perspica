//! The entry point that leads to the most changed code. The pull request comment and the check name it when
//! nothing else there says what to read first.

use crate::MultiFileResult;
use perspica_core::flow::StepKind;
use perspica_core::manifest::Side;

pub struct Entry<'a> {
    pub name: &'a str,
    pub file: &'a str,
    /// Its first changed line, when it has one on the new side.
    pub line: Option<usize>,
    /// Changed functions it calls, directly or through others.
    pub leads: usize,
}

/// The first entry point, or None when no changed function calls another.
pub fn entry(multi: &MultiFileResult) -> Option<Entry<'_>> {
    let steps: Vec<_> = multi.cross_file.reading_order.iter().filter(|s| s.kind == StepKind::Function).collect();
    let first = steps.iter().position(|s| s.depth == 0)?;
    let s = steps[first];
    // What it calls is listed under it, until the next entry point.
    let leads = steps[first + 1..].iter().take_while(|s| s.depth > 0).filter(|s| !s.repeat).count();
    if leads == 0 {
        return None;
    }
    let line = multi.results.iter().flat_map(|r| r.manifest.locations())
        .filter(|(id, l)| s.entry_ids.contains(id) && !matches!(l.side, Side::Old) && l.line_start > 0)
        .map(|(_, l)| l.line_start).min();
    Some(Entry { name: &s.name, file: &s.file, line, leads })
}

/// "It leads to 3 more changed functions."
pub fn leads_to(n: usize) -> String {
    match n {
        1 => "It leads to 1 more changed function.".into(),
        n => format!("It leads to {n} more changed functions."),
    }
}
