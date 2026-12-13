//! Bounded line reading: a hostile or buggy client cannot make the engine buffer an unbounded line.
use std::io::{self, BufRead};

#[derive(Debug, PartialEq, Eq)]
pub enum LineRead {
    /// `buf` holds one line, without its newline.
    Line,
    /// The line exceeded the limit. It has been consumed up to and including its newline and `buf` is empty.
    TooLong,
    Eof,
}

pub fn read_line_limited<R: BufRead>(r: &mut R, buf: &mut Vec<u8>, max: usize) -> io::Result<LineRead> {
    buf.clear();
    let mut too_long = false;
    let mut any = false;
    loop {
        let chunk = r.fill_buf()?;
        if chunk.is_empty() {
            return Ok(if too_long {
                LineRead::TooLong
            } else if any {
                LineRead::Line
            } else {
                LineRead::Eof
            });
        }
        any = true;
        match chunk.iter().position(|&b| b == b'\n') {
            Some(i) => {
                if !too_long {
                    if buf.len() + i > max {
                        too_long = true;
                        buf.clear();
                    } else {
                        buf.extend_from_slice(&chunk[..i]);
                    }
                }
                r.consume(i + 1);
                return Ok(if too_long { LineRead::TooLong } else { LineRead::Line });
            }
            None => {
                let n = chunk.len();
                if !too_long {
                    if buf.len() + n > max {
                        too_long = true;
                        buf.clear();
                    } else {
                        buf.extend_from_slice(chunk);
                    }
                }
                r.consume(n);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Cursor;

    #[test]
    fn reads_lines_and_eof() {
        let mut r = Cursor::new(b"one\ntwo\nthree".to_vec());
        let mut b = Vec::new();
        assert_eq!(read_line_limited(&mut r, &mut b, 100).unwrap(), LineRead::Line);
        assert_eq!(b, b"one");
        assert_eq!(read_line_limited(&mut r, &mut b, 100).unwrap(), LineRead::Line);
        assert_eq!(b, b"two");
        assert_eq!(read_line_limited(&mut r, &mut b, 100).unwrap(), LineRead::Line, "an unterminated last line is still a line");
        assert_eq!(b, b"three");
        assert_eq!(read_line_limited(&mut r, &mut b, 100).unwrap(), LineRead::Eof);
    }

    #[test]
    fn an_oversized_line_is_skipped_and_the_next_one_still_reads() {
        let mut data = vec![b'x'; 50];
        data.push(b'\n');
        data.extend_from_slice(b"ok\n");
        let mut r = Cursor::new(data);
        let mut b = Vec::new();
        assert_eq!(read_line_limited(&mut r, &mut b, 10).unwrap(), LineRead::TooLong);
        assert!(b.is_empty());
        assert_eq!(read_line_limited(&mut r, &mut b, 10).unwrap(), LineRead::Line);
        assert_eq!(b, b"ok");
    }
}
