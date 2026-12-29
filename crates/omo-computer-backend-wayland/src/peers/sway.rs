//! Private sway trees and scripted screencopy replies.
use crate::backend::command::CommandRunner;
use crate::sway::SwayIpc;
use std::{collections::VecDeque, io};

/// A tree shaped like sway's `GET_TREE` reply: one output, one workspace, a focused Wayland
/// client (a `con` leaf) and a floating XWayland client (a `floating_con` leaf).
pub(crate) const TREE_JSON: &str = r#"{
  "id": 1, "name": "root", "type": "root", "border": "none", "layout": "splith",
  "rect": { "x": 0, "y": 0, "width": 1600, "height": 1000 }, "focused": false,
  "nodes": [
    {
      "id": 13, "name": "FIXTURE-1", "type": "output", "focused": false,
      "rect": { "x": 0, "y": 0, "width": 1600, "height": 1000 },
      "nodes": [
        {
          "id": 11, "name": "1", "type": "workspace", "focused": false,
          "rect": { "x": 0, "y": 0, "width": 1600, "height": 1000 },
          "nodes": [
            {
              "id": 12, "name": "notes: todo.txt", "type": "con", "app_id": "notes", "shell": "xdg_shell",
              "focused": true, "visible": true, "pid": null, "window": null, "window_properties": null,
              "rect": { "x": 20, "y": 56, "width": 1560, "height": 924 },
              "nodes": [], "floating_nodes": []
            }
          ],
          "floating_nodes": [
            {
              "id": 15, "name": "floaty", "type": "floating_con", "app_id": null, "shell": "xwayland",
              "focused": false, "visible": true, "pid": null, "window": 4194304,
              "window_properties": { "class": "XFloat", "instance": "xfloat", "title": "floaty" },
              "rect": { "x": 100, "y": 100, "width": 400, "height": 300 },
              "nodes": [], "floating_nodes": []
            }
          ]
        }
      ],
      "floating_nodes": []
    }
  ],
  "floating_nodes": []
}"#;

pub struct FakeRunner {
    calls: Vec<(String, Vec<String>)>,
    replies: VecDeque<io::Result<Vec<u8>>>,
}
impl FakeRunner {
    pub fn new(replies: Vec<io::Result<Vec<u8>>>) -> Self {
        Self {
            calls: vec![],
            replies: replies.into(),
        }
    }
    /// A PNG `grim` would print, filled with one color.
    pub(crate) fn png(width: u32, height: u32, pixel: [u8; 4]) -> io::Result<Vec<u8>> {
        let image = image::RgbaImage::from_pixel(width, height, image::Rgba(pixel));
        let mut bytes = std::io::Cursor::new(Vec::new());
        image::DynamicImage::ImageRgba8(image)
            .write_to(&mut bytes, image::ImageFormat::Png)
            .expect("encode png");
        Ok(bytes.into_inner())
    }

    pub fn calls(&self) -> &[(String, Vec<String>)] {
        &self.calls
    }
    pub fn args_of(&self, program: &str) -> Vec<Vec<String>> {
        self.calls
            .iter()
            .filter(|(name, _)| name == program)
            .map(|(_, args)| args.clone())
            .collect()
    }
}
impl CommandRunner for FakeRunner {
    fn run(&mut self, program: &str, args: &[String]) -> io::Result<Vec<u8>> {
        self.calls.push((program.to_owned(), args.to_vec()));
        self.replies.pop_front().expect("unexpected invocation")
    }
}

#[derive(Default)]
pub struct FakeSwayIpc(pub Option<Vec<u8>>);
impl SwayIpc for FakeSwayIpc {
    fn get_tree(&self) -> io::Result<Vec<u8>> {
        if let Some(reply) = &self.0 {
            return Ok(reply.clone());
        }
        let mut tree: serde_json::Value = serde_json::from_str(TREE_JSON)?;
        tree["nodes"][0]["nodes"][0]["nodes"][0]["pid"] = std::process::id().into();
        Ok(serde_json::to_vec(&tree)?)
    }
}
